import { NextRequest, NextResponse } from 'next/server';
import { dispatchToInstaBox, InstaBoxRequestPayload } from '@/lib/instabox';

interface IncomingBody {
  nodeIndex?: number;
  payload?: InstaBoxRequestPayload;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const body = (await req.json()) as IncomingBody;
    const result = await dispatchToInstaBox(body.payload ?? {}, body.nodeIndex);

    return NextResponse.json(result, {
      status: result.success ? 200 : 502,
    });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Invalid JSON payload',
      },
      { status: 400 }
    );
  }
}
