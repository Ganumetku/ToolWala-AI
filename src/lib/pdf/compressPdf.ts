import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api';
import { loadPdfJs } from '@/lib/pdf/pdfjsWorker';

export interface RasterCompressionStep {
  scale: number;
  quality: number;
}

export interface CompressPdfOptions {
  /** Target maximum output size in bytes (triggers raster fallback only when lossless exceeds target). */
  targetMaxBytes?: number;
  /** Whether to ignore PDF encryption when loading with pdf-lib (default: false). */
  ignoreEncryption?: boolean;
  /** Attempt raster JPEG re-compression even without targetMaxBytes (useful for high/maximum presets). */
  allowRasterCompression?: boolean;
  /** Scale/JPEG quality steps for rasterized fallback. */
  rasterSteps?: RasterCompressionStep[];
  /** Strip document metadata fields when saving via pdf-lib. */
  stripMetadata?: boolean;
  /** Progress callback receiving 0..100. */
  onProgress?: (pct: number) => void;
}

export interface CompressPdfResult {
  bytes: Uint8Array;
  originalSize: number;
  finalSize: number;
  reductionPct: number;
  alreadyOptimized: boolean;
  method: 'lossless' | 'rasterized' | 'original';
}

const DEFAULT_RASTER_STEPS: RasterCompressionStep[] = [
  { scale: 1.5, quality: 0.78 },
  { scale: 1.35, quality: 0.65 },
  { scale: 1.15, quality: 0.55 },
  { scale: 1.0, quality: 0.45 },
  { scale: 0.85, quality: 0.36 },
];

async function canvasToJpegBytes(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to encode canvas page as JPEG.'));
      },
      'image/jpeg',
      quality
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Compresses a PDF purely in the browser.
 * 1. Runs lossless object-stream compression (`useObjectStreams: true`) via pdf-lib.
 * 2. If needed (`targetMaxBytes` exceeded or `allowRasterCompression` enabled), tries
 *    progressive page rasterization via pdfjs-dist + JPEG encoding.
 * 3. Guarantees the returned PDF is never larger than the original file.
 */
export async function compressPdfFile(
  file: File,
  options: CompressPdfOptions = {}
): Promise<CompressPdfResult> {
  const {
    targetMaxBytes,
    ignoreEncryption = false,
    allowRasterCompression = false,
    rasterSteps = DEFAULT_RASTER_STEPS,
    stripMetadata = false,
    onProgress,
  } = options;

  onProgress?.(15);
  const originalBytes = new Uint8Array(await file.arrayBuffer());
  const originalSize = originalBytes.length;

  const { PDFDocument } = await import('pdf-lib');
  onProgress?.(35);

  const pdfDoc = await PDFDocument.load(originalBytes, {
    ignoreEncryption,
    updateMetadata: false,
  });

  if (stripMetadata) {
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setCreator('');
    pdfDoc.setProducer('');
  }

  onProgress?.(55);
  // Always enable object streams so PDF objects/xref are Flate-compressed instead of expanded.
  const losslessBytes = await pdfDoc.save({
    useObjectStreams: true,
    addDefaultPage: false,
  });

  let bestBytes: Uint8Array =
    losslessBytes.length < originalSize ? losslessBytes : originalBytes;
  let bestMethod: CompressPdfResult['method'] =
    losslessBytes.length < originalSize ? 'lossless' : 'original';

  const needsRasterPass =
    typeof document !== 'undefined' &&
    ((targetMaxBytes !== undefined && bestBytes.length > targetMaxBytes) ||
      allowRasterCompression);

  if (needsRasterPass && rasterSteps.length > 0) {
    onProgress?.(65);
    let pdfjsDoc: PDFDocumentProxy | null = null;
    try {
      const pdfjsLib = await loadPdfJs();
      // Pass a copy because pdf.js transfers the underlying ArrayBuffer to its worker.
      const loadedDoc = await pdfjsLib.getDocument({ data: originalBytes.slice() }).promise;
      pdfjsDoc = loadedDoc;
      const numPages = loadedDoc.numPages;

      for (let stepIdx = 0; stepIdx < rasterSteps.length; stepIdx++) {
        const { scale, quality } = rasterSteps[stepIdx];
        const outDoc = await PDFDocument.create();

        for (let pageNum = 1; pageNum <= numPages; pageNum++) {
          const page = await loadedDoc.getPage(pageNum);
          const baseViewport = page.getViewport({ scale: 1 });
          const renderViewport = page.getViewport({ scale });

          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.floor(renderViewport.width));
          canvas.height = Math.max(1, Math.floor(renderViewport.height));
          const ctx = canvas.getContext('2d');

          if (!ctx) {
            throw new Error('Could not initialize 2D canvas context for PDF compression.');
          }

          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          await page.render({
            canvasContext: ctx,
            canvas,
            viewport: renderViewport,
          }).promise;

          const jpegBytes = await canvasToJpegBytes(canvas, quality);
          canvas.width = 0;
          canvas.height = 0;

          const embeddedImage = await outDoc.embedJpg(jpegBytes);
          const outPage = outDoc.addPage([baseViewport.width, baseViewport.height]);
          outPage.drawImage(embeddedImage, {
            x: 0,
            y: 0,
            width: baseViewport.width,
            height: baseViewport.height,
          });
        }

        const candidateBytes = await outDoc.save({
          useObjectStreams: true,
          addDefaultPage: false,
        });

        if (candidateBytes.length < bestBytes.length) {
          bestBytes = candidateBytes;
          bestMethod = 'rasterized';
        }

        const stepProgress = 65 + Math.round(((stepIdx + 1) / rasterSteps.length) * 30);
        onProgress?.(Math.min(95, stepProgress));

        if (targetMaxBytes !== undefined && bestBytes.length <= targetMaxBytes) {
          break;
        }
        // When not targeting a specific byte cap, stop once we have a meaningfully smaller raster result.
        if (targetMaxBytes === undefined && bestMethod === 'rasterized') {
          break;
        }
      }
    } catch (rasterErr) {
      // Keep the lossless/original result if rasterization fails (e.g., encrypted or unsupported PDF).
      console.warn('PDF raster compression fallback skipped:', rasterErr);
    } finally {
      if (pdfjsDoc && typeof pdfjsDoc.destroy === 'function') {
        await pdfjsDoc.destroy().catch(() => {});
      }
    }
  }

  onProgress?.(100);

  if (bestBytes.length >= originalSize) {
    return {
      bytes: originalBytes,
      originalSize,
      finalSize: originalSize,
      reductionPct: 0,
      alreadyOptimized: true,
      method: 'original',
    };
  }

  const reductionPct =
    originalSize > 0 ? ((originalSize - bestBytes.length) / originalSize) * 100 : 0;

  return {
    bytes: bestBytes,
    originalSize,
    finalSize: bestBytes.length,
    reductionPct,
    alreadyOptimized: false,
    method: bestMethod,
  };
}
