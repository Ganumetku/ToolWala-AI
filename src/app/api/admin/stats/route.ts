import { NextRequest, NextResponse } from 'next/server';
import { isAdmin, createServiceClient, createRequestSupabaseClient } from '@/lib/supabase/server';
import { getPublicTools } from '@/lib/tools-server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  if (!(await isAdmin(request))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient() || (await createRequestSupabaseClient(request));

  let totalVisitors = 0;
  let totalUsage = 0;

  if (supabase) {
    const { count: visitorCount } = await supabase
      .from('visitor_sessions')
      .select('*', { count: 'exact', head: true })
      .eq('is_bot', false);

    const { count: usageCount } = await supabase
      .from('page_views')
      .select('*', { count: 'exact', head: true })
      .eq('is_bot', false);

    totalVisitors = visitorCount || 0;
    totalUsage = usageCount || 0;
  }

  const publicTools = await getPublicTools();

  return NextResponse.json({
    totalUsers: 0,
    totalVisitors,
    totalUsage,
    activeSessions: 0,
    popularTools: publicTools.slice(0, 4).map((t) => ({
      name: t.title,
      count: 0,
      category: t.category,
      growth: '+0%',
    })),
    recentLogs: [],
  });
}
