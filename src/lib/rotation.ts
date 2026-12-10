// Penjadwalan hidup VM InstaBox.
//
// mode "continuous" (default): semua node hidup terus. Batas sesi platform
// (maks 8 jam) di-reset dengan suspend singkat lalu resume, satu node per tick
// supaya tidak pernah semua mati.
//
// mode "daily": jadwal lama 00:00 mulai node 1, tiap slot H jam, setelah semua
// kebagian semua dihidupkan.

export type RotationMode = 'continuous' | 'daily';

export interface RotationPlan {
  mode: RotationMode;
  timeZone: string;
  slotHours: number;
  localTime: string;
  dayKey: string;
  minutesSinceMidnight: number;
  rotationSlots: number;
  phase: 'rotation' | 'all';
  /** 0-based; -1 saat semua node aktif */
  activeIndex: number;
  activeIndices: number[];
  maxDailyAliveMinutes: number;
}

function localParts(now: Date, timeZone: string): { dayKey: string; minutes: number; localTime: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));

  return {
    dayKey: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: hour * 60 + minute,
    localTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function getRotationMode(): RotationMode {
  return process.env.INSTABOX_MODE === 'daily' ? 'daily' : 'continuous';
}

export function getRotationPlan(nodeCount: number, now: Date = new Date()): RotationPlan {
  const slotHoursRaw = Number(process.env.INSTABOX_ROTATION_HOURS || '2');
  const slotHours = Number.isFinite(slotHoursRaw) && slotHoursRaw > 0 ? slotHoursRaw : 2;
  const timeZone = process.env.INSTABOX_ROTATION_TZ || 'Asia/Jakarta';
  const mode = getRotationMode();

  const { dayKey, minutes, localTime } = localParts(now, timeZone);
  const allIndices = Array.from({ length: nodeCount }, (_, i) => i);

  if (mode === 'continuous') {
    return {
      mode,
      timeZone,
      slotHours,
      localTime,
      dayKey,
      minutesSinceMidnight: minutes,
      rotationSlots: 0,
      phase: 'all',
      activeIndex: -1,
      activeIndices: allIndices,
      // target maksimal: 24 jam/node/hari
      maxDailyAliveMinutes: 24 * 60,
    };
  }

  const slotMinutes = slotHours * 60;
  const totalSlots = Math.floor((24 * 60) / slotMinutes);
  const rotationSlots = Math.max(0, Math.min(nodeCount, totalSlots));
  const slotIndex = Math.floor(minutes / slotMinutes);
  const phase: RotationPlan['phase'] = slotIndex < rotationSlots ? 'rotation' : 'all';

  return {
    mode,
    timeZone,
    slotHours,
    localTime,
    dayKey,
    minutesSinceMidnight: minutes,
    rotationSlots,
    phase,
    activeIndex: phase === 'rotation' ? slotIndex : -1,
    activeIndices: phase === 'rotation' ? [slotIndex] : allIndices,
    maxDailyAliveMinutes:
      rotationSlots > 0 ? slotMinutes + Math.max(0, 24 * 60 - rotationSlots * slotMinutes) : 0,
  };
}

/** Perkiraan menit hidup dari jadwal (fallback kalau data tersimpan belum ada). */
export function getNodeAliveMinutes(plan: RotationPlan, nodeIndex: number): number {
  if (plan.mode === 'continuous') return plan.minutesSinceMidnight;

  const slotMinutes = plan.slotHours * 60;
  const slotStart = nodeIndex * slotMinutes;

  if (plan.phase === 'rotation') {
    const index = plan.activeIndex;
    if (index === nodeIndex) return Math.max(0, plan.minutesSinceMidnight - slotStart);
    return nodeIndex < index ? slotMinutes : 0;
  }

  return slotMinutes + Math.max(0, plan.minutesSinceMidnight - plan.rotationSlots * slotMinutes);
}

export function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.floor(minutes));
  return `${Math.floor(total / 60)}j ${total % 60}m`;
}
