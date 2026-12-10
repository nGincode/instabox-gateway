// Jadwal rotasi harian (deterministik, tanpa storage):
// 00:00 mulai node 1, tiap slot H jam pindah node berikutnya.
// Setelah semua node kebagian satu slot, semua node dihidupkan sampai 24:00.
// Karena dihitung dari jam, jadwal tetap benar walau gateway deploy ulang.

export interface RotationPlan {
  timeZone: string;
  slotHours: number;
  localTime: string;
  dayKey: string;
  minutesSinceMidnight: number;
  rotationSlots: number;
  phase: 'rotation' | 'all';
  /** 0-based; -1 saat phase 'all' */
  activeIndex: number;
  activeIndices: number[];
  rotationHoursPerDay: number;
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
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));

  return {
    dayKey: `${year}-${month}-${day}`,
    minutes: hour * 60 + minute,
    localTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function getRotationPlan(nodeCount: number, now: Date = new Date()): RotationPlan {
  const slotHoursRaw = Number(process.env.INSTABOX_ROTATION_HOURS || '2');
  const slotHours = Number.isFinite(slotHoursRaw) && slotHoursRaw > 0 ? slotHoursRaw : 2;
  const timeZone = process.env.INSTABOX_ROTATION_TZ || 'Asia/Jakarta';

  const { dayKey, minutes, localTime } = localParts(now, timeZone);
  const slotMinutes = slotHours * 60;
  const totalSlots = Math.floor((24 * 60) / slotMinutes);
  const rotationSlots = Math.max(0, Math.min(nodeCount, totalSlots));
  const slotIndex = Math.floor(minutes / slotMinutes);

  const phase: RotationPlan['phase'] = slotIndex < rotationSlots ? 'rotation' : 'all';
  const activeIndex = phase === 'rotation' ? slotIndex : -1;
  const activeIndices = phase === 'rotation' ? [slotIndex] : Array.from({ length: nodeCount }, (_, i) => i);

  const allPhaseStartMinutes = rotationSlots * slotMinutes;
  const maxDailyAliveMinutes =
    rotationSlots > 0 ? slotMinutes + Math.max(0, 24 * 60 - allPhaseStartMinutes) : 0;

  return {
    timeZone,
    slotHours,
    localTime,
    dayKey,
    minutesSinceMidnight: minutes,
    rotationSlots,
    phase,
    activeIndex,
    activeIndices,
    rotationHoursPerDay: slotHours,
    maxDailyAliveMinutes,
  };
}

/** Menit hidup terjadwal untuk satu node (0-based index) pada hari berjalan. */
export function getNodeAliveMinutes(plan: RotationPlan, nodeIndex: number): number {
  const slotMinutes = plan.slotHours * 60;
  const slotStart = nodeIndex * slotMinutes;
  const slotEnd = slotStart + slotMinutes;

  if (plan.phase === 'rotation') {
    const index = plan.activeIndex;
    if (index === nodeIndex) return Math.max(0, plan.minutesSinceMidnight - slotStart);
    return nodeIndex < index ? slotMinutes : 0;
  }

  // phase 'all': slot rotasi node sudah selesai, lalu hidup sampai sekarang.
  return slotMinutes + Math.max(0, plan.minutesSinceMidnight - plan.rotationSlots * slotMinutes);
}

export function formatMinutes(minutes: number): string {
  const total = Math.max(0, Math.floor(minutes));
  return `${Math.floor(total / 60)}j ${total % 60}m`;
}
