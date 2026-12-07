import { AiGateway } from './ai.gateway';
import { AiConfig, waNumber } from './ai.config';
import { matchCity, matchRegions, normalizeAr } from './ai.match';
import { describeSize, SIZE_LABEL_AR, SizeClass, toSizeClass } from './ai.size';

// Tools the model can call. Everything returned to the model comes from the company's
// real data. The model never touches the database directly.

const MAX_SIGNS_TO_MODEL = 8;
const MAX_PRICED = 6;
const MAX_QUOTED = 12; // signs listed (and priced) per quote
const DAY = 86400000;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const shiftDate = (s: string, days: number) => iso(new Date(new Date(s).getTime() + days * DAY));

export type SignStatus = 'free' | 'partial' | 'booked';

// The roadsign API returns only signs available for the requested dates. These
// statuses stay as a safety net for responses that do include booked signs.
export function signStatus(s: any): SignStatus {
    if (!s.is_booked) return 'free';
    return Array.isArray(s.available_date_ranges) && s.available_date_ranges.length ? 'partial' : 'booked';
}

/** Did the customer ever name a size (صغير/كبير/3×6 ...)? Size filters are only allowed then. */
const SIZE_WORDS = /صغير|متوسط|وسط|كبير|ضخم|عملاق|small|medium|large|big|huge|\d+(?:[.,]\d+)?\s*[xX×*]\s*\d+/i;
export const customerAskedForSize = (text?: string) => text === undefined || SIZE_WORDS.test(text);

/** "3×1.5 م" from the template's real width x height. */
const sizeText = (t: any) => {
    const d = describeSize(t);
    return d?.width_m && d?.height_m ? `${d.width_m}×${d.height_m} م` : d ? `${d.area_m2} م²` : undefined;
};

const sizeInfo = (t: any) => {
    const d = describeSize(t);
    return d ? { size_class: d.size_class, size_label: d.size_label, area_m2: d.area_m2, width_m: d.width_m, height_m: d.height_m } : {};
};

export function compactSign(s: any) {
    return {
        id: s.id,
        code: s.roadsign_code,
        status: signStatus(s),
        free_ranges: s.available_date_ranges?.length ? s.available_date_ranges : undefined,
        place: s.place,
        directions: s.directions,
        region: s.region?.name,
        region_id: s.region_id,
        city: s.city?.name,
        size_m: sizeText(s.template),
        template_id: s.template_id,
        template: s.template
            ? { model: s.template.model, type: s.template.type, display: s.template.display_type, size: s.template.size, ...sizeInfo(s.template) }
            : undefined,
        // Real data only. null stays absent so the model cannot "fill in" numbers.
        audience_data: s.ai_results || undefined,
    };
}

export function card(s: any) {
    return {
        id: s.id,
        code: s.roadsign_code,
        status: signStatus(s),
        place: s.place,
        directions: s.directions,
        region: s.region?.name,
        city: s.city?.name,
        template: s.template && {
            id: s.template.id, model: s.template.model, type: s.template.type,
            display_type: s.template.display_type, size: s.template.size, image: s.template.image, ...sizeInfo(s.template),
        },
        image: s.image,
        lat: s.latitudeX,
        lng: s.longitudeY,
        free_ranges: s.available_date_ranges,
    };
}

export interface AgentContext {
    known: Map<number, any>;
    shown: { id: number; price: number | null }[];
    period: { start_date: string; end_date: string } | null;
    /** What the customer told Salma about themselves (saved via save_lead, shown to admins). */
    lead?: Record<string, string>;
    /** Sign ids that genuinely match what the customer asked for (last search). Only these may become cards. */
    presentable?: Set<number>;
    /** Free WhatsApp hand-off (wa.me link with a prefilled message). No WhatsApp API involved. */
    whatsapp?: { url: string; phone: string; text: string } | null;
    /** The answers collected by the fixed scenario (kept server-side for the WhatsApp message). */
    request?: Record<string, any>;
    /** Everything the customer wrote in this conversation (used to refuse size filters nobody asked for). */
    userText?: string;
}

export function createTools(deps: { cfg: AiConfig; data: AiGateway; ctx: AgentContext }) {
    const { cfg, data, ctx } = deps;
    const remember = (signs: any[]) => signs.forEach((s) => ctx.known.set(Number(s.id), s));

    /**
     * The region is decided HERE from the real region list, never guessed by the model:
     * `region` (the customer's words) is matched by name; a bare `region_id` must exist and belong to the city.
     * Returns null when no region was asked for.
     */
    async function resolveRegion(a: { city_id?: number; region?: string; region_id?: number }) {
        const hasName = !!String(a.region ?? '').trim();
        if (!hasName && !a.region_id) return { region: null as any };
        const regions = await data.regions();
        const inCity = (r: any) => !a.city_id || Number(r.city_id) === Number(a.city_id);
        let chosen: any;
        if (hasName) {
            const m = matchRegions(String(a.region), regions, a.city_id);
            if (!m.matches.length) {
                return { error: { error: 'region_not_found', region: a.region, available_regions: regions.filter(inCity).map((r: any) => r.name).slice(0, 60),
                    message: 'هذه المنطقة غير موجودة في قاعدة بياناتنا لهذه المحافظة. قولي ذلك بصراحة واعرضي المناطق المتوفرة. لا تبحثي في منطقة أخرى بدلاً منها.' } };
            }
            if (!m.confident) {
                return { error: { error: 'region_ambiguous', options: m.matches.map((x) => x.name), message: 'اسألي الزبون أي منطقة يقصد من options قبل البحث.' } };
            }
            chosen = regions.find((r: any) => Number(r.id) === m.matches[0].id);
        } else {
            chosen = regions.find((r: any) => Number(r.id) === Number(a.region_id));
            if (!chosen || !inCity(chosen)) {
                return { error: { error: 'invalid_region_id', message: 'region_id غير صحيح لهذه المحافظة. لا تخمّني الأرقام: مرري اسم المنطقة كما كتبه الزبون في region.' } };
            }
        }
        const base = normalizeAr(chosen.name);
        const related = regions
            .filter((r: any) => Number(r.id) !== Number(chosen.id) && Number(r.city_id) === Number(chosen.city_id) && normalizeAr(r.name).includes(base))
            .map((r: any) => r.name);
        return { region: { id: Number(chosen.id), name: String(chosen.name), city_id: Number(chosen.city_id), related } };
    }

    async function priceOf(signs: any[], start: string, end: string, opts: { product_type?: number; printing_id?: number } = {}) {
        const payload = {
            roadsigns: signs.map((s) => ({
                road_sign_id: s.id,
                booking_faces: s.faces_number || 1,
                start_date: start,
                end_date: end,
                number_of_reserved_panels: s.panels_number || 1,
            })),
            product_type: opts.product_type ?? cfg.productType,
            start_date: start,
            end_date: end,
            is_extend: 0,
            printing_id: opts.printing_id ?? cfg.printingId,
        };
        const r = await data.calculate(payload);
        const a = r?.amount ?? {};
        return {
            total_price: a.total_price as number | undefined,
            advertising_price: a.total_advertising_price,
            printing_price: a.total_printing_price,
            units: a.units,
            per_sign: (a.details || []).map((d: any) => ({ id: d.road_sign_id, face_price: d.face_price })),
            currency: cfg.currency,
        };
    }

    const impl: Record<string, (args: any) => Promise<any>> = {
        async list_cities() {
            return (await data.cities()).map((c: any) => ({ id: c.id, name: c.name }));
        },

        async list_printings() {
            return (await data.printings()).map((r: any) => ({ id: Number(r.id), type: r.type, price_per_space_unit: Number(r.price) }));
        },

        async list_regions({ city_id }) {
            return (await data.regions())
                .filter((r: any) => Number(r.city_id) === Number(city_id))
                .map((r: any) => ({ id: r.id, name: r.name }));
        },

        // Fuzzy region lookup over the REAL region list. Accepts a name or a whole sentence ("لوحات بجميلية حلب").
        // The city may be omitted: it is detected from the text, and each match says which city it belongs to.
        async find_region({ name, city_id }) {
            const [regions, cities] = await Promise.all([data.regions(), data.cities()]);
            const cityName = (id: number) => cities.find((c: any) => Number(c.id) === Number(id))?.name;
            const withCity = (ms: any[]) => ms.map((m) => ({ ...m, city: cityName(m.city_id) }));
            const detected = city_id ? null : matchCity(name, cities);
            const cid = city_id || detected?.id;

            const r = matchRegions(name, regions, cid);
            if (r.matches.length) return { found: true, confident: r.confident, city: detected?.name, matches: withCity(r.matches) };
            if (cid) {
                const other = matchRegions(name, regions);
                if (other.matches.length) return { found: false, in_other_city: withCity(other.matches) };
                // really not in our DB: hand over the real list so the customer can pick
                const list = regions.filter((x: any) => Number(x.city_id) === Number(cid)).map((x: any) => x.name);
                return { found: false, city: cityName(cid), available_regions: list.slice(0, 60), total_regions: list.length };
            }
            return { found: false };
        },

        // Sizes that really exist in our DB (decided by width x height), optionally for a city/region.
        async list_sizes({ city_id, region, region_id }) {
            const rr = await resolveRegion({ city_id, region, region_id });
            if (rr.error) return rr.error;
            const templates = await data.templates({ city_id, region_id: rr.region?.id });
            const groups: Record<string, any> = {};
            for (const t of templates) {
                const d = describeSize(t);
                if (!d) continue;
                const g = (groups[d.size_class] ||= { size_class: d.size_class, size_label: d.size_label, models: [] });
                g.models.push({ template_id: t.id, model: t.model, display: t.display_type, size: t.size, width_m: d.width_m, height_m: d.height_m, area_m2: d.area_m2 });
            }
            const order: SizeClass[] = ['small', 'medium', 'large', 'huge'];
            return {
                region: rr.region?.name,
                available_sizes: order.filter((k) => groups[k]).map((k) => groups[k]),
                missing_sizes: order.filter((k) => !groups[k]).map((k) => SIZE_LABEL_AR[k]),
            };
        },

        // Product types that have prices in our DB (labels only if the company configured them).
        async list_product_types() {
            const ids = await data.productTypes();
            return ids.map((id) => ({ id, label: cfg.productTypeLabels[String(id)] }));
        },

        // The scenario gate: a quote exists only once every fixed question is answered.
        // Finds free signs (region + size), prices them with the official calculator and shows the cards.
        async get_quote(a) {
            const missing: string[] = [];
            if (!a.city_id) missing.push('city_id (المحافظة)');
            if (!a.start_date || !a.end_date) missing.push('start_date/end_date (تاريخ البداية والنهاية)');
            if (!a.printing_id) missing.push('printing_id (نوع الطباعة، من list_printings)');
            if (a.product_type == null) missing.push('product_type (نوع المنتج، من list_product_types)');
            if (!String(a.company_name ?? '').trim()) missing.push('company_name (اسم الشركة)');
            if (missing.length) return { ready: false, missing, instruction: 'اسألي الزبون عن الناقص فقط ثم أعيدي الاستدعاء. لا تعطي أي سعر قبل ذلك.' };

            const found = await impl.search_signs({
                city_id: a.city_id, start_date: a.start_date, end_date: a.end_date,
                region: a.region, region_id: a.region_id, template_id: a.template_id, size_class: a.size_class,
            });
            if (found.error) return found;
            a = { ...a, region_id: found.region_id, size_class: found.size_class };
            // Every free sign that really matches (not only the few the model saw), smallest first.
            const free = [...(ctx.presentable ?? [])]
                .map((id) => ctx.known.get(id))
                .filter(Boolean)
                .sort((x, y) => (describeSize(x.template)?.area_m2 ?? 0) - (describeSize(y.template)?.area_m2 ?? 0) || String(x.roadsign_code).localeCompare(String(y.roadsign_code)));
            ctx.shown = [];
            if (!free.length) {
                return { ready: true, available: 0, region: found.region, other_sizes_here: found.other_sizes_here, message: 'لا توجد لوحات متاحة بهذه المواصفات في هذه الفترة. اعرضي على الزبون تغيير المنطقة/الحجم/التواريخ أو اقتراح مناطق أخرى.' };
            }
            // One official calculator call per sign (so each has its own price), a few at a time.
            const opts = { product_type: a.product_type, printing_id: a.printing_id };
            const batch = free.slice(0, MAX_QUOTED);
            const priced: { s: any; p: any }[] = [];
            for (let i = 0; i < batch.length; i += 6) {
                priced.push(...(await Promise.all(batch.slice(i, i + 6).map(async (s) => ({ s, p: await priceOf([s], a.start_date, a.end_date, opts).catch(() => null) })))));
            }
            const ok = priced.filter((x) => x.p?.total_price != null);
            if (!ok.length) return { error: 'calculator_failed', message: 'تعذّر حساب السعر الآن، اعتذري واقترحي المحاولة بعد قليل.' };
            ctx.shown = ok.map((x) => ({ id: Number(x.s.id), price: x.p.total_price }));
            ctx.period = { start_date: a.start_date, end_date: a.end_date };
            ctx.request = { ...a };
            (ctx.lead ||= {}).company = String(a.company_name).trim().slice(0, 200);

            const groups: Record<string, any> = {};
            for (const x of ok) {
                const d = describeSize(x.s.template);
                const key = d?.size_class ?? 'unknown';
                (groups[key] ||= { size_class: key, size_label: d?.size_label ?? 'غير محدد', signs: [] }).signs.push({
                    id: x.s.id,
                    code: x.s.roadsign_code,
                    name: x.s.place,
                    directions: x.s.directions,
                    region: x.s.region?.name,
                    size_m: sizeText(x.s.template),
                    model: x.s.template?.model,
                    display: x.s.template?.display_type,
                    width_m: d?.width_m,
                    height_m: d?.height_m,
                    area_m2: d?.area_m2,
                    price: x.p.total_price,
                    advertising_price: x.p.advertising_price,
                    printing_price: x.p.printing_price,
                });
            }
            return {
                ready: true,
                region: found.region,
                related_regions: found.related_regions,
                size_filter_ignored: found.size_filter_ignored,
                available_total: free.length,
                listed: ok.length,
                more_not_listed: free.length > ok.length ? free.length - ok.length : undefined,
                currency: cfg.currency,
                by_size: Object.values(groups),
                next: 'اعرضي اللوحات مصنفة حسب الحجم، لكل لوحة: اسمها/موقعها، مقاسها بالمتر، وسعرها. إن وُجد more_not_listed فاذكري ذلك واعرضي تضييق الطلب بحجم محدد. ثم اسألي: هل تريد إكمال الحجز عبر واتساب أم أقترح عليك لوحات في مناطق أخرى؟',
            };
        },

        // Free WhatsApp hand-off: the text is built here from verified data; the model only chooses the signs.
        async whatsapp_link({ sign_ids, city_id, customer_name }) {
            const r = ctx.request || {};
            const period = ctx.period;
            const ids = ((sign_ids as number[]) || []).map(Number).filter((id) => ctx.known.has(id));
            if (!ids.length || !period) return { error: 'no_quote_yet', message: 'لا يوجد عرض سعر بعد؛ استدعي get_quote أولاً.' };
            const signs = ids.map((id) => ctx.known.get(id));
            const p = await priceOf(signs, period.start_date, period.end_date, { product_type: r.product_type, printing_id: r.printing_id }).catch(() => null);
            const cities = await data.cities().catch(() => [] as any[]);
            const cityName = cities.find((c: any) => Number(c.id) === Number(city_id ?? r.city_id))?.name ?? signs[0]?.city?.name ?? '';
            const printing = (await data.printings().catch(() => [] as any[])).find((x: any) => Number(x.id) === Number(r.printing_id))?.type;
            const text = [
                `مرحباً، أرغب بحجز لوحات إعلانية (عبر ${cfg.agentName}):`,
                customer_name ? `الاسم: ${customer_name}` : '',
                `الشركة: ${r.company_name ?? ctx.lead?.company ?? ''}`,
                ctx.lead?.business_type ? `النشاط: ${ctx.lead.business_type}` : '',
                `المحافظة: ${cityName}`,
                `الفترة: من ${period.start_date} إلى ${period.end_date}`,
                printing ? `الطباعة: ${printing}` : '',
                r.product_type != null ? `نوع المنتج: ${cfg.productTypeLabels[String(r.product_type)] ?? r.product_type}` : '',
                'اللوحات:',
                ...signs.map((s) => `- ${s.roadsign_code ?? s.id} | ${s.region?.name ?? ''} | ${s.place ?? ''}${s.template?.size ? ' | ' + s.template.size : ''}`),
                p?.total_price != null ? `السعر المعروض: ${p.total_price} ${cfg.currency}` : '',
            ].filter(Boolean).join('\n');
            const phone = /حلب|aleppo/i.test(String(cityName)) ? cfg.contacts.aleppo : cfg.contacts.damascus;
            ctx.whatsapp = { url: `https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(text)}`, phone, text };
            return { created: true, phone, total_price: p?.total_price, note: 'الرابط يظهر للزبون كزر واتساب في الواجهة. لا تكتبي الرابط في ردك.' };
        },

        async search_signs({ city_id, start_date, end_date, region, region_id, template_id, size_class }) {
            ctx.presentable = new Set(); // a failed or empty search must not leave older signs presentable
            let wanted = toSizeClass(size_class);
            if (size_class && !wanted) return { error: 'invalid_size_class', allowed: ['small', 'medium', 'large', 'huge'] };
            // A size filter the customer never asked for hides real signs: drop it.
            const sizeIgnored = !!wanted && !customerAskedForSize(ctx.userText);
            if (sizeIgnored) wanted = null;
            const rr = await resolveRegion({ city_id, region, region_id });
            if (rr.error) return rr.error;
            const rid = rr.region?.id;
            const fetched = await data.roadsigns({ city_id, start_date, end_date, region_id: rid, template_id });
            // never trust the upstream filter alone: other regions are dropped here
            const inRegion = fetched.filter((s) => !rid || Number(s.region_id) === Number(rid));
            // size is decided from the real width x height of each sign's template
            const all = wanted ? inRegion.filter((s) => describeSize(s.template)?.size_class === wanted) : inRegion;
            remember(all);
            // Only free signs that really match the requested filters may be shown as cards.
            // An empty result stays empty: nothing is substituted.
            ctx.presentable = new Set(
                all
                    .filter((s) => signStatus(s) === 'free')
                    .filter((s) => !template_id || Number(s.template_id) === Number(template_id))
                    .map((s) => Number(s.id)),
            );
            const otherSizes: Record<string, number> = {};
            if (wanted) for (const s of inRegion) {
                const d = describeSize(s.template);
                if (d && d.size_class !== wanted) otherSizes[d.size_label] = (otherSizes[d.size_label] || 0) + 1;
            }
            const order = { free: 0, partial: 1, booked: 2 };
            const sorted = [...all].sort((a, b) => order[signStatus(a)] - order[signStatus(b)]);
            return {
                region: rr.region?.name,
                region_id: rid,
                related_regions: rr.region?.related.length ? rr.region.related : undefined,
                size_class: wanted ?? undefined,
                size_filter: wanted ? SIZE_LABEL_AR[wanted] : undefined,
                size_filter_ignored: sizeIgnored ? 'الزبون لم يطلب حجماً، فعُرضت كل الأحجام' : undefined,
                other_sizes_here: Object.keys(otherSizes).length ? otherSizes : undefined,
                total: all.length,
                free: all.filter((s) => signStatus(s) === 'free').length,
                partial: all.filter((s) => signStatus(s) === 'partial').length,
                signs: sorted.slice(0, MAX_SIGNS_TO_MODEL).map(compactSign),
                note: all.length > MAX_SIGNS_TO_MODEL ? `showing ${MAX_SIGNS_TO_MODEL} of ${all.length}; narrow by region/size` : undefined,
                rules: 'اذكري كل لوحة بمكانها (place) واتجاهها (directions) ومقاسها (size_m) كما هي حرفياً، ومنطقتها هي region فقط. لا تكتبي سعراً ولا "سيتم تحديده"؛ السعر يأتي من get_quote. إن كان related_regions موجوداً فأخبري الزبون أن لدينا أيضاً هذه المناطق القريبة.',
            };
        },

        async get_price({ sign_ids, start_date, end_date, product_type, printing_id }) {
            const signs = (sign_ids as number[]).map((id) => ctx.known.get(Number(id)) || { id: Number(id) });
            return priceOf(signs, start_date, end_date, { product_type, printing_id });
        },

        // Deterministic alternatives engine: the model only narrates the result.
        async suggest_alternatives({ city_id, start_date, end_date, region, region_id: rawRegionId, template_id, max_price, size_class }) {
            const rr = await resolveRegion({ city_id, region, region_id: rawRegionId });
            if (rr.error) return rr.error;
            const region_id = rr.region?.id;
            const wanted = customerAskedForSize(ctx.userText) ? toSizeClass(size_class) : null;
            const bySize = (rows: any[]) => (wanted ? rows.filter((s) => describeSize(s.template)?.size_class === wanted) : rows);
            const pool = bySize(await data.roadsigns({ city_id, start_date, end_date }));
            remember(pool);
            const free = pool.filter((s) => signStatus(s) === 'free');
            const sameRegion = (s: any) => !!region_id && Number(s.region_id) === Number(region_id);
            const sameTemplate = (s: any) => !!template_id && Number(s.template_id) === Number(template_id);

            const groups: Record<string, any[]> = {
                other_template_same_region: free.filter((s) => sameRegion(s) && !sameTemplate(s)),
                other_region_same_template: free.filter((s) => !sameRegion(s) && (!template_id || sameTemplate(s))),
                other_region_other_template: free.filter((s) => !sameRegion(s) && !!template_id && !sameTemplate(s)),
            };

            // Same place, different dates: a week earlier / later.
            const shifted: Record<string, { start_date: string; end_date: string; signs: any[] }> = {};
            for (const days of [-7, 7]) {
                const s2 = shiftDate(start_date, days);
                const e2 = shiftDate(end_date, days);
                if (new Date(s2) < new Date(iso(new Date()))) continue;
                const rows = bySize(await data.roadsigns({ city_id, region_id, template_id, start_date: s2, end_date: e2 }));
                remember(rows);
                const f = rows.filter((s) => signStatus(s) === 'free');
                if (f.length) shifted[`${days > 0 ? 'plus' : 'minus'}_7_days`] = { start_date: s2, end_date: e2, signs: f };
            }

            const partial = pool.filter((s) => signStatus(s) === 'partial' && (!region_id || sameRegion(s)));

            // Price a few candidates (one calculator call each, in parallel, capped).
            let budget = MAX_PRICED;
            const priceFirst = async (signs: any[], s: string, e: string) => {
                const pick = signs.slice(0, 2).slice(0, Math.max(budget, 0));
                budget -= pick.length;
                return Promise.all(
                    pick.map(async (sg) => {
                        const p = await priceOf([sg], s, e).catch(() => null);
                        return { ...compactSign(sg), price: p?.total_price, currency: cfg.currency };
                    }),
                );
            };

            const out: Record<string, any> = {};
            for (const [k, v] of Object.entries(groups)) {
                if (!v.length) continue;
                let items = await priceFirst(v, start_date, end_date);
                if (max_price) items = items.filter((i) => i.price == null || i.price <= max_price);
                if (items.length) out[k] = { count: v.length, examples: items };
            }
            for (const [k, v] of Object.entries(shifted)) {
                const items = await priceFirst(v.signs, v.start_date, v.end_date);
                out[k] = { start_date: v.start_date, end_date: v.end_date, count: v.signs.length, examples: items };
            }
            if (partial.length) out.partially_free_here = partial.slice(0, 3).map(compactSign);

            // Alternatives are shown only because the customer asked for them (see prompt).
            const presentable = (ctx.presentable ||= new Set());
            Object.values(out).forEach((g: any) =>
                (Array.isArray(g) ? g : g.examples || []).forEach((s: any) => presentable.add(Number(s.id))),
            );

            return Object.keys(out).length ? out : { none: true, message: 'no alternatives found for these filters' };
        },

        // Remember who the customer is (name, company, business, goal...). Visible to admins.
        async save_lead(args: any) {
            const keys = ['name', 'company', 'business_type', 'business_details', 'target_audience', 'campaign_goal', 'budget', 'city', 'dates', 'phone', 'notes'];
            const lead = (ctx.lead ||= {});
            for (const k of keys) {
                const v = args?.[k];
                if (typeof v === 'string' && v.trim()) lead[k] = v.trim().slice(0, 500);
            }
            return { saved: true, lead };
        },

        // Cards shown in the UI. Prices come from the official calculator, one call per card.
        async present_signs({ sign_ids, start_date, end_date }) {
            const ids = [...new Set(((sign_ids as any[]) || []).map(Number))].filter((id) => ctx.known.has(id) && ctx.presentable?.has(id)).slice(0, 4);
            const items = await Promise.all(
                ids.map(async (id) => {
                    const p = await priceOf([ctx.known.get(id)], start_date, end_date).catch(() => null);
                    return { id, price: p?.total_price ?? null };
                }),
            );
            ctx.shown = items;
            ctx.period = { start_date, end_date };
            return { displayed: items.length, prices: items, currency: cfg.currency };
        },
    };

    const fn = (name: string, description: string, properties: Record<string, any>, required: string[] = []) => ({
        type: 'function' as const,
        function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
    });
    const int = { type: 'integer' };
    const str = { type: 'string' };

    const regionProp = { type: 'string', description: 'اسم المنطقة كما كتبه الزبون (مثلاً: الحمدانية، دوار الاطفائية). يُطابَق مع قاعدة البيانات في الخادم. فضّليه دائماً على region_id.' };
    const regionIdProp = { type: 'integer', description: 'فقط إن رجع حرفياً من find_region/list_regions. لا تخمّنيه أبداً.' };
    const sizeProp = { type: 'string', enum: ['small', 'medium', 'large', 'huge'], description: 'صغير/متوسط/كبير/ضخم بحسب الطول×العرض الحقيقي للوحة' };

    const schemas = [
        fn('list_cities', 'قائمة المدن مع ids. استدعِها لتحويل اسم المدينة (مثلاً دمشق) إلى city_id.', {}),
        fn('list_printings', 'أنواع الطباعة وأسعارها (فلكس عاكس، فلكس عادي، طباعة خارجية). الافتراضي فلكس عادي؛ اذكري الخيارات فقط إذا سأل الزبون عن الطباعة.', {}),
        fn('list_regions', 'مناطق مدينة معينة مع ids. لتحويل اسم منطقة إلى region_id.', { city_id: int }, ['city_id']),
        fn(
            'find_region',
            'ابحثي عن منطقة في قاعدة بياناتنا الحقيقية. مرري نص الزبون كما كتبه (اسم المنطقة أو الجملة كاملة، يتحمل الأخطاء الإملائية واللهجة: جميلية/جمايلية/جمالية). city_id اختياري: يُستنتج من النص، وكل نتيجة تذكر مدينتها. استخدميها دائماً قبل أن تقولي "لا توجد منطقة". إن كانت confident=false أو وُجد أكثر من احتمال، اسألي الزبون "تقصد كذا؟". إن لم توجد فستُرجع available_regions الحقيقية لتعرضيها.',
            { name: str, city_id: int },
            ['name'],
        ),
        fn(
            'search_signs',
            'ابحث عن لوحات متاحة في مدينة ضمن فترة. region (اسم المنطقة) و size_class اختياريان؛ لا تمرري size_class إلا إن طلب الزبون حجماً صراحةً.',
            { city_id: int, start_date: { ...str, description: 'YYYY-MM-DD' }, end_date: { ...str, description: 'YYYY-MM-DD' }, region: regionProp, region_id: regionIdProp, template_id: int, size_class: sizeProp },
            ['city_id', 'start_date', 'end_date'],
        ),
        fn(
            'list_sizes',
            'الأحجام (صغير/متوسط/كبير/ضخم) الموجودة فعلاً في قاعدة بياناتنا، محسوبة من الطول×العرض، اختيارياً لمدينة/منطقة. اعرضي للزبون فقط ما تُرجعه هذه الأداة.',
            { city_id: int, region: regionProp, region_id: regionIdProp },
        ),
        fn('list_product_types', 'أنواع المنتج المتاحة (ids وأسماؤها إن وُجدت) لسؤال الزبون عن نوع المنتج.', {}),
        fn(
            'get_quote',
            'عرض السعر الرسمي (يستدعي حاسبة السعر get-calculate-Amount). لا تعطي سعراً بدونها. تُرجع missing إن نقص شيء من الأسئلة الثابتة. تبحث عن اللوحات المتاحة وغير المحجوزة وتعرض كروتها بأسعارها.',
            {
                city_id: int, region: regionProp, region_id: regionIdProp, size_class: sizeProp, template_id: int,
                start_date: { ...str, description: 'YYYY-MM-DD' }, end_date: { ...str, description: 'YYYY-MM-DD' },
                printing_id: { ...int, description: 'نوع الطباعة من list_printings' },
                product_type: { ...int, description: 'نوع المنتج من list_product_types' },
                company_name: str,
            },
            ['city_id', 'start_date', 'end_date', 'printing_id', 'product_type', 'company_name'],
        ),
        fn(
            'whatsapp_link',
            'عندما يوافق الزبون على إكمال الحجز: يجهّز رسالة واتساب جاهزة (رابط مجاني، بدون API) تظهر له كزر في الواجهة. مرري اللوحات التي اختارها.',
            { sign_ids: { type: 'array', items: int }, city_id: int, customer_name: str },
            ['sign_ids'],
        ),
        fn(
            'get_price',
            'السعر الرسمي لحجز لوحة أو أكثر ضمن فترة (من نظام الشركة). لا تحسب السعر بنفسك أبداً.',
            { sign_ids: { type: 'array', items: int }, start_date: str, end_date: str, product_type: int, printing_id: int },
            ['sign_ids', 'start_date', 'end_date'],
        ),
        fn(
            'suggest_alternatives',
            'بدائل حقيقية ومسعّرة عندما يطلب الزبون صراحةً بدائل أو يقول غالي/لم يعجبني: قالب آخر، منطقة أخرى، أو تواريخ قريبة. لا تستدعِها تلقائياً عند غياب النتائج.',
            { city_id: int, start_date: str, end_date: str, region: regionProp, region_id: regionIdProp, template_id: int, size_class: sizeProp, max_price: { type: 'number', description: 'ميزانية الزبون إن ذكرها' } },
            ['city_id', 'start_date', 'end_date'],
        ),
        fn(
            'save_lead',
            'احفظي معلومات الزبون كلما عرفتِ شيئاً جديداً عنه (الاسم، الشركة، نوع النشاط، تفاصيل مهمة، الجمهور، الغاية، الميزانية...). استدعيها بصمت دون أن تذكري ذلك للزبون. أرسلي فقط الحقول التي عرفتِها.',
            {
                name: str, company: str, business_type: str, business_details: str, target_audience: str,
                campaign_goal: { ...str, description: 'branding | marketing | launch | event | retention | other' },
                budget: str, city: str, dates: str, phone: str, notes: str,
            },
        ),
        fn(
            'present_signs',
            'اعرض للزبون كروت اللوحات (صورة وموقع وسعر رسمي) في الواجهة. استدعِها بأفضل 1-3 لوحات توصي بها فقط، بعد البحث، مع فترة الحجز المطلوبة.',
            { sign_ids: { type: 'array', items: int, maxItems: 4 }, start_date: str, end_date: str },
            ['sign_ids', 'start_date', 'end_date'],
        ),
    ];

    return { impl, schemas };
}
