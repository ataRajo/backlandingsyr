// Fuzzy matching of Arabic place names (typos, spelling variants, dialect: جميلية / جمايلية / جمالية).

const STOP = /^(حي|منطقه|منطقة|شارع|ساحه|ساحة|منطقت|بحي|بمنطقه|بمنطقة)\s+/;

export function normalizeAr(input: string): string {
    let s = String(input ?? '')
        .toLowerCase()
        .replace(/[ً-ٰٟـ]/g, '') // diacritics, tatweel
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ي')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    s = s.replace(STOP, '');
    // drop the definite article and the "ب" (in) prefix on each word
    s = s
        .split(' ')
        .map((w) => w.replace(/^ال/, '').replace(/^(بال|وال)/, ''))
        .join(' ');
    return s.replace(/(.)\1+/g, '$1'); // collapse repeated letters
}

// Treat the long vowels as the same sound so جمايلية ~ جميلية ~ جمالية.
const skeleton = (s: string) => s.replace(/[اويه]/g, '');

export function levenshtein(a: string, b: string): number {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return dp[a.length][b.length];
}

export function similarity(query: string, candidate: string): number {
    const q = normalizeAr(query);
    const c = normalizeAr(candidate);
    if (!q || !c) return 0;
    if (q === c) return 1;
    if (c.includes(q) || q.includes(c)) return Math.min(q.length, c.length) / Math.max(q.length, c.length) < 0.5 ? 0.6 : 0.9;
    const plain = 1 - levenshtein(q, c) / Math.max(q.length, c.length);
    const qs = skeleton(q);
    const cs = skeleton(c);
    const sk = qs && cs ? 1 - levenshtein(qs, cs) / Math.max(qs.length, cs.length) : 0;
    return Math.max(plain, sk * 0.95);
}

export interface RegionMatch {
    id: number;
    name: string;
    city_id: number;
    score: number;
}

/** Best similarity between a region name and any 1-3 word window of a longer sentence ("لوحات بجميلية حلب"). */
export function similarityInText(text: string, candidate: string): number {
    const whole = similarity(text, candidate);
    const words = normalizeAr(text).split(' ').filter(Boolean);
    const c = normalizeAr(candidate);
    if (words.length < 2 || c.length < 3) return whole;
    const span = Math.min(3, c.split(' ').length + 1);
    let best = whole;
    for (let n = 1; n <= Math.min(span, words.length); n++)
        for (let i = 0; i + n <= words.length; i++) {
            const w = words.slice(i, i + n).join(' ');
            // also try without a one-letter attached preposition (ب في / ل إلى / و و): بجميلية ~ جميلية
            const variants = /^[بولفك]/.test(w) && w.length > 4 ? [w, w.slice(1)] : [w];
            for (const v of variants) {
                if (v.length < 3) continue;
                // inside a sentence only an (almost) full-name hit counts, so "حي" or "لوحات" never match half a name
                const sc = v === c ? 1 : similarity(v, candidate);
                if (sc >= 0.8) best = Math.max(best, sc);
            }
        }
    return best;
}

/** Best region candidates for a free-text name or sentence. `confident` only when one is clearly the right one. */
export function matchRegions(query: string, regions: any[], cityId?: number) {
    const pool = regions.filter((r) => !cityId || Number(r.city_id) === Number(cityId));
    const ranked: RegionMatch[] = pool
        .map((r) => ({ id: Number(r.id), name: String(r.name), city_id: Number(r.city_id), score: Math.round(similarityInText(query, r.name) * 100) / 100 }))
        .filter((m) => m.score >= 0.6)
        // on a tie the more specific (longer) name wins: "الحمدانية دوار الاطفائية" -> "الحمدانية - دوار الاطفائية"
        .sort((a, b) => b.score - a.score || normalizeAr(b.name).length - normalizeAr(a.name).length)
        .slice(0, 4);
    const [first, second] = ranked;
    const narrower = !!second && second.score === first?.score && normalizeAr(first.name).includes(normalizeAr(second.name));
    const confident = !!first && first.score >= 0.8 && (!second || first.score - second.score >= 0.1 || narrower);
    return { confident, matches: ranked };
}

/** City named anywhere in the text (حلب / بحلب / مدينة حلب). */
export function matchCity(text: string, cities: any[]): { id: number; name: string } | null {
    let best: { id: number; name: string; score: number } | null = null;
    for (const c of cities) {
        const sc = similarityInText(text, c.name);
        if (sc >= 0.85 && (!best || sc > best.score)) best = { id: Number(c.id), name: String(c.name), score: sc };
    }
    return best && { id: best.id, name: best.name };
}
