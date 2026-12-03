import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, createServiceClient, createRequestSupabaseClient } from '@/lib/supabase/server';
import { getPublicTools } from '@/lib/tools-server';
import { resolveCountryName } from '@/lib/geo';
import {
  resolveAnalyticsTimeRange,
  formatIstHourLabel,
  formatIstDayLabel,
  getIstCalendarParts,
  istToUtc,
} from '@/lib/date-utils';
import type { SupabaseClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 1000;

async function fetchAllRows<T = any>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>
): Promise<T[]> {
  const rows: T[] = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildQuery(from, from + PAGE_SIZE - 1);
    if (error) {
      console.error('Supabase paginated query error:', error);
      break;
    }
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

function formatRelativeTime(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins} min${diffMins > 1 ? 's' : ''} ago`;
  if (diffHours < 24) return `${diffHours} hr${diffHours > 1 ? 's' : ''} ago`;
  if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;

  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function applyTrafficFilter(query: any, trafficType: string): any {
  if (trafficType === 'human') return query.eq('is_bot', false);
  if (trafficType === 'bot') return query.eq('is_bot', true);
  return query;
}

export async function GET(request: NextRequest) {
  try {
    // 1. Authenticate Admin session
    if (!(await isAdmin(request))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabase: SupabaseClient | null =
      createServiceClient() || (await createRequestSupabaseClient(request));
    if (!supabase) {
      return NextResponse.json({ error: 'Database connection failed' }, { status: 500 });
    }

    // 2. Parse range & traffic filters with Asia/Kolkata timezone
    const searchParams = request.nextUrl.searchParams;
    const filter = searchParams.get('filter') || '7days';
    const trafficType = searchParams.get('trafficType') || 'human'; // 'human' | 'bot' | 'all'
    const start = searchParams.get('start');
    const end = searchParams.get('end');

    const now = new Date();
    const timeRange = resolveAnalyticsTimeRange(filter, start, end, now);

    const currentStartIso = timeRange.currentStart.toISOString();
    const currentEndIso = timeRange.currentEnd.toISOString();
    const prevStartIso = timeRange.prevStart.toISOString();
    const prevEndIso = timeRange.prevEnd.toISOString();

    // Today and Yesterday IST windows for summary KPIs
    const todayStart = istToUtc(timeRange.istYear, timeRange.istMonth, timeRange.istDate, 0, 0, 0, 0);
    const yesterdayStart = istToUtc(timeRange.istYear, timeRange.istMonth, timeRange.istDate - 1, 0, 0, 0, 0);
    const yesterdayEnd = istToUtc(timeRange.istYear, timeRange.istMonth, timeRange.istDate - 1, 23, 59, 59, 999);

    // 5-minute active window for live active user tracking
    const activeWindowStartIso = new Date(now.getTime() - 5 * 60 * 1000).toISOString();

    // 3. Execute queries in parallel (paginated for data arrays so >1,000 rows are never truncated)
    const [
      curSessions,
      curViews,
      curUsage,
      curEvents,
      activeViewsRes,
      prevSessionsCountRes,
      prevViewsCountRes,
      prevUsageCountRes,
      recentEventsRes,
      humanPeriodSessionsRes,
      humanPeriodViewsRes,
      botPeriodSessionsRes,
      botPeriodViewsRes,
      botSessionsData,
      yesterdayTodaySessions,
      yesterdayTodayViews,
      allTimeVisitorRows,
      allTimeSessionsRes,
      allTimeViewsRes,
    ] = await Promise.all([
      fetchAllRows((from, to) =>
        applyTrafficFilter(
          supabase
            .from('visitor_sessions')
            .select('session_id, visitor_id, country, device, referrer, is_bot, bot_category, bot_name, created_at')
            .gte('created_at', currentStartIso)
            .lte('created_at', currentEndIso)
            .order('created_at', { ascending: true })
            .range(from, to),
          trafficType
        )
      ),
      fetchAllRows((from, to) =>
        applyTrafficFilter(
          supabase
            .from('page_views')
            .select('session_id, visitor_id, route, created_at, is_bot')
            .gte('created_at', currentStartIso)
            .lte('created_at', currentEndIso)
            .order('created_at', { ascending: true })
            .range(from, to),
          trafficType
        )
      ),
      fetchAllRows((from, to) =>
        applyTrafficFilter(
          supabase
            .from('tool_usage')
            .select('session_id, tool_name, category, route, created_at, is_bot')
            .gte('created_at', currentStartIso)
            .lte('created_at', currentEndIso)
            .range(from, to),
          trafficType
        )
      ),
      fetchAllRows((from, to) =>
        applyTrafficFilter(
          supabase
            .from('analytics_events')
            .select('id, session_id, event_name, tool_name, route, metadata, country, created_at, is_bot')
            .gte('created_at', currentStartIso)
            .lte('created_at', currentEndIso)
            .range(from, to),
          trafficType
        )
      ),
      applyTrafficFilter(
        supabase.from('page_views').select('session_id, visitor_id').gte('created_at', activeWindowStartIso),
        trafficType
      ),
      applyTrafficFilter(
        supabase.from('visitor_sessions').select('*', { count: 'exact', head: true }).gte('created_at', prevStartIso).lte('created_at', prevEndIso),
        trafficType
      ),
      applyTrafficFilter(
        supabase.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', prevStartIso).lte('created_at', prevEndIso),
        trafficType
      ),
      applyTrafficFilter(
        supabase.from('tool_usage').select('*', { count: 'exact', head: true }).gte('created_at', prevStartIso).lte('created_at', prevEndIso),
        trafficType
      ),
      applyTrafficFilter(
        supabase.from('analytics_events').select('*').order('created_at', { ascending: false }).limit(20),
        trafficType
      ),
      supabase.from('visitor_sessions').select('*', { count: 'exact', head: true }).gte('created_at', currentStartIso).lte('created_at', currentEndIso).eq('is_bot', false),
      supabase.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', currentStartIso).lte('created_at', currentEndIso).eq('is_bot', false),
      supabase.from('visitor_sessions').select('*', { count: 'exact', head: true }).gte('created_at', currentStartIso).lte('created_at', currentEndIso).eq('is_bot', true),
      supabase.from('page_views').select('*', { count: 'exact', head: true }).gte('created_at', currentStartIso).lte('created_at', currentEndIso).eq('is_bot', true),
      fetchAllRows((from, to) =>
        supabase
          .from('visitor_sessions')
          .select('bot_category, bot_name')
          .gte('created_at', currentStartIso)
          .lte('created_at', currentEndIso)
          .eq('is_bot', true)
          .range(from, to)
      ),
      fetchAllRows((from, to) =>
        supabase
          .from('visitor_sessions')
          .select('visitor_id, session_id, created_at')
          .eq('is_bot', false)
          .gte('created_at', yesterdayStart.toISOString())
          .lte('created_at', now.toISOString())
          .range(from, to)
      ),
      fetchAllRows((from, to) =>
        supabase
          .from('page_views')
          .select('visitor_id, session_id, created_at')
          .eq('is_bot', false)
          .gte('created_at', yesterdayStart.toISOString())
          .lte('created_at', now.toISOString())
          .range(from, to)
      ),
      fetchAllRows((from, to) =>
        supabase
          .from('visitor_sessions')
          .select('visitor_id')
          .eq('is_bot', false)
          .not('visitor_id', 'is', null)
          .range(from, to)
      ),
      supabase.from('visitor_sessions').select('*', { count: 'exact', head: true }).eq('is_bot', false),
      supabase.from('page_views').select('*', { count: 'exact', head: true }).eq('is_bot', false),
    ]);

    const activeViews: Array<{ session_id?: string | null; visitor_id?: string | null }> = activeViewsRes.data || [];
    const prevSessionsCount = prevSessionsCountRes.count || 0;
    const prevViewsCount = prevViewsCountRes.count || 0;
    const prevUsageCount = prevUsageCountRes.count || 0;
    const recentEvents: Array<any> = recentEventsRes.data || [];
    const humanPeriodSessions = humanPeriodSessionsRes.count || 0;
    const humanPeriodViews = humanPeriodViewsRes.count || 0;
    const totalBotsCount = botPeriodSessionsRes.count || 0;
    const totalBotViews = botPeriodViewsRes.count || 0;

    // 4. Compute Today / Yesterday / All-Time Unique Human Visitors
    const todayVisitorSet = new Set<string>();
    const yesterdayVisitorSet = new Set<string>();
    const todayMs = todayStart.getTime();
    const yesterdayStartMs = yesterdayStart.getTime();
    const yesterdayEndMs = yesterdayEnd.getTime();

    const assignVisitorBucket = (row: { visitor_id?: string | null; created_at: string }) => {
      if (!row.visitor_id) return;
      const t = new Date(row.created_at).getTime();
      if (t >= todayMs) {
        todayVisitorSet.add(row.visitor_id);
      } else if (t >= yesterdayStartMs && t <= yesterdayEndMs) {
        yesterdayVisitorSet.add(row.visitor_id);
      }
    };
    yesterdayTodaySessions.forEach(assignVisitorBucket);
    yesterdayTodayViews.forEach(assignVisitorBucket);

    const allTimeVisitorSet = new Set<string>();
    allTimeVisitorRows.forEach((r) => {
      if (r.visitor_id) allTimeVisitorSet.add(r.visitor_id);
    });

    const todayUniqueVisitors = todayVisitorSet.size;
    const yesterdayUniqueVisitors = yesterdayVisitorSet.size;
    const allTimeUniqueVisitors = allTimeVisitorSet.size;
    const allTimeSessions = allTimeSessionsRes.count || 0;
    const allTimePageViews = allTimeViewsRes.count || 0;

    // 5. Compute Period KPI Metrics (Deduplicated)
    const uniqueSessionsSet = new Set<string>(curSessions.map((s) => s.session_id).filter(Boolean));
    const totalVisitors = uniqueSessionsSet.size;

    const verifiedVisitorsSet = new Set<string>();
    curSessions.forEach((s) => {
      if (s.visitor_id) verifiedVisitorsSet.add(s.visitor_id);
    });
    curViews.forEach((v) => {
      if (v.visitor_id) verifiedVisitorsSet.add(v.visitor_id);
    });
    const totalUsers = verifiedVisitorsSet.size;

    // Active Users (last 5 minutes) = distinct visitor_id || session_id
    const activeVisitorsSet = new Set<string>();
    activeViews.forEach((v) => {
      const key = v.visitor_id || v.session_id;
      if (key) activeVisitorsSet.add(key);
    });
    const activeSessions = activeVisitorsSet.size;

    const toolUsages = curUsage.length;
    const pageViews = curViews.length;
    const conversionRate = pageViews > 0 ? Number(((toolUsages / pageViews) * 100).toFixed(1)) : 0;

    // Average session duration (0 when <2 views in a session — never fabricate)
    let totalDurationSeconds = 0;
    let sessionsWithMultipleViews = 0;
    if (curViews.length > 0) {
      const viewsBySession: Record<string, number[]> = {};
      curViews.forEach((v) => {
        const t = new Date(v.created_at).getTime();
        if (!viewsBySession[v.session_id]) viewsBySession[v.session_id] = [];
        viewsBySession[v.session_id].push(t);
      });
      Object.values(viewsBySession).forEach((times) => {
        if (times.length > 1) {
          const max = Math.max(...times);
          const min = Math.min(...times);
          totalDurationSeconds += (max - min) / 1000;
          sessionsWithMultipleViews++;
        }
      });
    }
    const avgDurationSec =
      sessionsWithMultipleViews > 0 ? Math.round(totalDurationSeconds / sessionsWithMultipleViews) : 0;
    const formatDuration = (sec: number) => {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}m ${s}s`;
    };
    const avgVisitDuration = formatDuration(avgDurationSec);

    const calcGrowth = (curr: number, prev: number) => {
      if (prev === 0) return curr > 0 ? '+100.0%' : '0.0%';
      const diff = ((curr - prev) / prev) * 100;
      return `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`;
    };

    const visitorsChange = calcGrowth(totalVisitors, prevSessionsCount);
    const viewsChange = calcGrowth(pageViews, prevViewsCount);
    const usagesChange = calcGrowth(toolUsages, prevUsageCount);
    const activeChange = activeSessions > 0 ? 'Live' : '0';

    // 6. Generate daily/hourly views & visitors data for chart in Asia/Kolkata timezone
    const dailyUsageDataMap = new Map<
      string,
      { views: number; runs: number; sessions: Set<string>; visitors: Set<string> }
    >();

    if (filter === 'today') {
      for (let h = 0; h < 24; h++) {
        const bucketUtc = istToUtc(timeRange.istYear, timeRange.istMonth, timeRange.istDate, h, 0, 0, 0);
        const label = formatIstHourLabel(bucketUtc);
        dailyUsageDataMap.set(label, { views: 0, runs: 0, sessions: new Set(), visitors: new Set() });
      }
    } else if (filter === 'custom' && start && end) {
      const startParts = getIstCalendarParts(timeRange.currentStart);
      const endParts = getIstCalendarParts(timeRange.currentEnd);
      const startUtcMidnight = istToUtc(startParts.year, startParts.month, startParts.date, 0, 0, 0, 0);
      const endUtcMidnight = istToUtc(endParts.year, endParts.month, endParts.date, 0, 0, 0, 0);
      const totalDays = Math.min(
        90,
        Math.max(1, Math.round((endUtcMidnight.getTime() - startUtcMidnight.getTime()) / 86400000) + 1)
      );
      for (let i = 0; i < totalDays; i++) {
        const d = istToUtc(startParts.year, startParts.month, startParts.date + i, 0, 0, 0, 0);
        const label = formatIstDayLabel(d);
        dailyUsageDataMap.set(label, { views: 0, runs: 0, sessions: new Set(), visitors: new Set() });
      }
    } else {
      const daysCount = filter === '30days' ? 30 : 7;
      for (let i = daysCount - 1; i >= 0; i--) {
        const d = istToUtc(timeRange.istYear, timeRange.istMonth, timeRange.istDate - i, 0, 0, 0, 0);
        const label = formatIstDayLabel(d);
        dailyUsageDataMap.set(label, { views: 0, runs: 0, sessions: new Set(), visitors: new Set() });
      }
    }

    curSessions.forEach((s) => {
      const d = new Date(s.created_at);
      const label = filter === 'today' ? formatIstHourLabel(d) : formatIstDayLabel(d);
      const bucket = dailyUsageDataMap.get(label);
      if (bucket) {
        if (s.session_id) bucket.sessions.add(s.session_id);
        const visKey = s.visitor_id || s.session_id;
        if (visKey) bucket.visitors.add(visKey);
      }
    });

    curViews.forEach((v) => {
      const d = new Date(v.created_at);
      const label = filter === 'today' ? formatIstHourLabel(d) : formatIstDayLabel(d);
      const bucket = dailyUsageDataMap.get(label);
      if (bucket) {
        bucket.views++;
        if (v.session_id) bucket.sessions.add(v.session_id);
        const visKey = v.visitor_id || v.session_id;
        if (visKey) bucket.visitors.add(visKey);
      }
    });

    curUsage.forEach((u) => {
      const d = new Date(u.created_at);
      const label = filter === 'today' ? formatIstHourLabel(d) : formatIstDayLabel(d);
      const bucket = dailyUsageDataMap.get(label);
      if (bucket) {
        bucket.runs++;
      }
    });

    const dailyUsageData = Array.from(dailyUsageDataMap.entries()).map(([name, val]) => ({
      name,
      views: val.views,
      runs: val.runs,
      visitors: val.visitors.size,
      sessions: val.sessions.size,
      usage: val.runs,
    }));

    // 7. Device Demographics Pie Chart
    const devices: Record<string, number> = { desktop: 0, mobile: 0, tablet: 0 };
    curSessions.forEach((s) => {
      const dev = (s.device || 'desktop').toLowerCase();
      if (dev.includes('mobile')) devices.mobile++;
      else if (dev.includes('tablet')) devices.tablet++;
      else devices.desktop++;
    });
    const deviceData = [
      { name: 'Desktop', value: devices.desktop, color: '#3b82f6' },
      { name: 'Mobile', value: devices.mobile, color: '#22d3ee' },
      { name: 'Tablet', value: devices.tablet, color: '#8b5cf6' },
    ];

    // 8. Top countries (Normalized ISO/name resolution from actual sessions)
    const countriesMap = new Map<string, number>();
    curSessions.forEach((s) => {
      const c = resolveCountryName(s.country);
      countriesMap.set(c, (countriesMap.get(c) || 0) + 1);
    });
    const topCountries = Array.from(countriesMap.entries())
      .map(([name, value]) => ({
        name,
        value,
        percentage: totalVisitors > 0 ? `${Math.round((value / totalVisitors) * 100)}%` : '0%',
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 6);

    // 9. Traffic Referral Channels
    const referrersMap = new Map<string, number>();
    curSessions.forEach((s) => {
      let ref = s.referrer || 'Direct';
      if (ref.startsWith('http://') || ref.startsWith('https://')) {
        try {
          ref = new URL(ref).hostname;
        } catch {
          // keep raw
        }
      }
      if (ref === 'localhost' || ref.includes('toolwala.co')) {
        ref = 'Direct';
      }
      referrersMap.set(ref, (referrersMap.get(ref) || 0) + 1);
    });
    const trafficSourcesData = Array.from(referrersMap.entries())
      .map(([name, value]) => ({
        name,
        value,
        percentage: totalVisitors > 0 ? `${Math.round((value / totalVisitors) * 100)}%` : '0%',
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);

    // 10. Popular categories
    const categoriesMap = new Map<string, number>();
    curUsage.forEach((u) => {
      const cat = u.category || 'Utility Tools';
      categoriesMap.set(cat, (categoriesMap.get(cat) || 0) + 1);
    });
    const popularCategories = Array.from(categoriesMap.entries())
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);

    // 11. Search queries list
    const searchMap = new Map<string, number>();
    curEvents.forEach((e) => {
      if (e.event_name === 'search_used' && e.metadata && e.metadata.query) {
        const q = String(e.metadata.query).trim().toLowerCase();
        if (q) searchMap.set(q, (searchMap.get(q) || 0) + 1);
      }
    });
    const searchQueries = Array.from(searchMap.entries())
      .map(([query, count]) => ({ query, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    // 12. Blog Views list
    const blogMap = new Map<string, number>();
    curEvents.forEach((e) => {
      if (e.event_name === 'blog_opened' && e.metadata && (e.metadata.blogSlug || e.metadata.slug)) {
        const slug = e.metadata.blogSlug || e.metadata.slug;
        blogMap.set(slug, (blogMap.get(slug) || 0) + 1);
      }
    });
    const blogViews = Array.from(blogMap.entries())
      .map(([slug, views]) => ({ slug, views }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 5);

    // 13. Top Performing Tools (Real recorded tool page views)
    const publicTools = await getPublicTools();
    const toolViewsMap = new Map<string, number>();
    const toolRunsMap = new Map<string, number>();

    curViews.forEach((v) => {
      if (v.route && v.route.includes('/tools/')) {
        const routeSegment = (v.route.split('/tools/')[1] || '').replace(/\/$/, '');
        const toolMatch = publicTools.find((pt) => {
          const cleanHref = pt.href.replace(/^\/tools\//, '').replace(/\/$/, '');
          return routeSegment === cleanHref || routeSegment === pt.slug;
        });
        if (toolMatch) {
          toolViewsMap.set(toolMatch.slug, (toolViewsMap.get(toolMatch.slug) || 0) + 1);
        }
      }
    });

    curUsage.forEach((u) => {
      const nameOrRoute = u.tool_name || u.route || '';
      const toolMatch = publicTools.find(
        (pt) =>
          pt.title.toLowerCase() === nameOrRoute.toLowerCase() ||
          pt.slug === nameOrRoute ||
          (u.route && u.route.includes(pt.slug))
      );
      if (toolMatch) {
        toolRunsMap.set(toolMatch.slug, (toolRunsMap.get(toolMatch.slug) || 0) + 1);
      }
    });

    const popularTools = publicTools
      .map((pt) => {
        const views = toolViewsMap.get(pt.slug) || 0;
        const count = toolRunsMap.get(pt.slug) || 0;
        const growthPct = views > 0 ? ((count / views) * 100).toFixed(0) : '0';

        return {
          id: pt.id,
          name: pt.title,
          category: pt.category,
          count,
          views,
          growth: `+${growthPct}%`,
        };
      })
      .sort((a, b) => {
        const valA = a.views > 0 ? a.views : a.count;
        const valB = b.views > 0 ? b.views : b.count;
        if (valB !== valA) return valB - valA;
        return b.views + b.count - (a.views + a.count);
      })
      .slice(0, 10);

    // 14. Recent logs feed (Last 20 events)
    const recentLogs = recentEvents.map((e: any, index: number) => {
      let action = 'Interaction logged';
      if (e.event_name === 'tool_used') action = 'Opened tool';
      else if (e.event_name === 'calculator_used') action = 'Calculated values';
      else if (e.event_name === 'image_uploaded') action = 'Uploaded source image';
      else if (e.event_name === 'pdf_processed') action = 'Processed PDF document';
      else if (e.event_name === 'ai_generated') action = 'Generated AI model result';
      else if (e.event_name === 'blog_opened') action = 'Opened blog article';
      else if (e.event_name === 'category_opened') action = 'Opened category folder';
      else if (e.event_name === 'search_used') action = `Searched for "${e.metadata?.query || ''}"`;
      else if (e.event_name === 'file_downloaded') action = 'Downloaded output file';
      else if (e.event_name === 'button_clicked') action = `Clicked button "${e.metadata?.buttonId || ''}"`;

      return {
        id: e.id || String(index),
        action,
        tool: e.tool_name || 'Platform Core',
        user: `guest_${e.session_id ? e.session_id.substring(8, 13) : 'unknown'}${e.country ? ` (${resolveCountryName(e.country)})` : ''}`,
        status: 'success',
        time: formatRelativeTime(e.created_at),
      };
    });

    // 15. Human vs Bot Telemetry Breakdown
    const botCategoryMap = new Map<string, number>();
    const botNameMap = new Map<string, number>();
    botSessionsData.forEach((b) => {
      const cat = b.bot_category || 'automated_tool';
      const name = b.bot_name || 'Generic Bot';
      botCategoryMap.set(cat, (botCategoryMap.get(cat) || 0) + 1);
      botNameMap.set(name, (botNameMap.get(name) || 0) + 1);
    });

    const totalAllSessions = humanPeriodSessions + totalBotsCount;
    const botPercentage = totalAllSessions > 0 ? `${Math.round((totalBotsCount / totalAllSessions) * 100)}%` : '0%';

    const botStats = {
      totalBotSessions: totalBotsCount,
      totalBotViews,
      botPercentage,
      byCategory: Array.from(botCategoryMap.entries()).map(([category, count]) => ({ category, count })),
      byName: Array.from(botNameMap.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count),
    };

    const humanVsBots = {
      humanSessions: humanPeriodSessions,
      humanPageViews: humanPeriodViews,
      botSessions: totalBotsCount,
      botPageViews: totalBotViews,
    };

    const response = NextResponse.json({
      trafficType,
      totalUsers,
      totalVisitors,
      pageViews,
      totalUsage: toolUsages,
      activeSessions,
      todayUniqueVisitors,
      yesterdayUniqueVisitors,
      allTimeUniqueVisitors,
      allTimeSessions,
      allTimePageViews,
      humanVsBots,
      visitorsChange,
      viewsChange,
      usagesChange,
      activeChange,
      avgVisitDuration,
      conversionRate,
      deviceData,
      topCountries,
      trafficSourcesData,
      popularCategories,
      searchQueries,
      blogViews,
      popularTools,
      recentLogs,
      dailyUsageData,
      botStats,
    });

    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
    response.headers.set('Pragma', 'no-cache');
    response.headers.set('Expires', '0');

    return response;
  } catch (error: any) {
    console.error('Error generating dashboard stats:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
