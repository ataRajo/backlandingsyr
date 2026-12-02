// Sign sizes come from the templates table (template.size like "900X300" or "6X3"; model like TRB / EXL).
// "Small / medium / large" is derived from the real width x height, never from a hard-coded model list.

export type SizeClass = 'small' | 'medium' | 'large' | 'huge';

/**
 * Upper bounds in square metres (width x height). Company definition:
 * small 2-3 | medium 5-8 | large 12-29 | huge 30-40+. The gaps between them (3-5, 8-12) are split at the midpoint.
 */
export const SIZE_LIMITS = { small: 4, medium: 10, large: 29 };

export const SIZE_LABEL_AR: Record<SizeClass, string> = { small: 'صغير', medium: 'متوسط', large: 'كبير', huge: 'ضخم' };

export interface ParsedSize {
    width_m: number;
    height_m: number;
    area_m2: number;
}

/** "900X300", "6x3", "300×800", "3*6" -> metres. Values >= 50 are treated as centimetres. */
export function parseSize(size?: string | null): ParsedSize | null {
    const m = String(size ?? '').match(/(\d+(?:[.,]\d+)?)\s*[xX×*]\s*(\d+(?:[.,]\d+)?)/);
    if (!m) return null;
    const toM = (v: string) => {
        const n = Number(v.replace(',', '.'));
        return n >= 50 ? n / 100 : n;
    };
    const a = toM(m[1]);
    const b = toM(m[2]);
    if (!a || !b) return null;
    const width = Math.max(a, b);
    const height = Math.min(a, b);
    return { width_m: round(width), height_m: round(height), area_m2: round(width * height) };
}

const round = (n: number) => Math.round(n * 100) / 100;

export function sizeClassOf(area: number): SizeClass {
    return area <= SIZE_LIMITS.small ? 'small' : area <= SIZE_LIMITS.medium ? 'medium' : area <= SIZE_LIMITS.large ? 'large' : 'huge';
}

/** Size info for a template; falls back to advertising_space (m²) when size is not parseable. */
export function describeSize(t: { size?: string | null; advertising_space?: any } | null | undefined) {
    if (!t) return null;
    const p = parseSize(t.size);
    const area = p?.area_m2 ?? (Number(t.advertising_space) > 0 ? Number(t.advertising_space) : null);
    if (area == null) return null;
    const cls = sizeClassOf(area);
    return {
        raw: t.size ?? undefined,
        width_m: p?.width_m,
        height_m: p?.height_m,
        area_m2: area,
        size_class: cls,
        size_label: SIZE_LABEL_AR[cls],
    };
}

/** Accepts صغير/متوسط/كبير/ضخم/small/... and returns the class, or null. */
export function toSizeClass(v?: string | null): SizeClass | null {
    const s = String(v ?? '').trim().toLowerCase();
    if (/^(small|s|صغير|صغيره|صغيرة)$/.test(s)) return 'small';
    if (/^(medium|m|متوسط|وسط|متوسطه|متوسطة)$/.test(s)) return 'medium';
    if (/^(large|big|l|كبير|كبيره|كبيرة)$/.test(s)) return 'large';
    if (/^(huge|xl|xxl|ضخم|ضخمه|ضخمة|عملاق)$/.test(s)) return 'huge';
    return null;
}
