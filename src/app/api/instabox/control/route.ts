import { NextRequest, NextResponse } from 'next/server';
import { runInstaboxAction, type InstaboxAction } from '@/lib/instabox-control';

interface Body {
  action?: string;
  machineId?: string;
  nodeIndex?: number;
}

const ALLOWED = new Set<InstaboxAction>(['status', 'start', 'resume', 'suspend', 'stop']);

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const body = (await req.json().catch(() => ({}))) as Body;
    const action = String(body.action || '').trim().toLowerCase() as InstaboxAction;
    if (!ALLOWED.has(action)) {
      return NextResponse.json({ ok: false, error: 'action wajib: status|start|resume|suspend|stop' }, { status: 400 });
    }

    const result = await runInstaboxAction({
      action,
      machineId: body.machineId,
      nodeIndex: typeof body.nodeIndex === 'number' ? body.nodeIndex : undefined,
    });

    return NextResponse.json(result, { status: result.ok ? 200 : (result.status && result.status >= 400 ? result.status : 500) });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unknown error';
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
