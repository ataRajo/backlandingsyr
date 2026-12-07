import { runAgent } from './ai.agent';
import { AiGateway } from './ai.gateway';
import { AiConfig } from './ai.config';
import { createTools, signStatus } from './ai.tools';
import { describeSize } from './ai.size';

// Fake data source with the same shapes as the real landsyr/tsyrback responses.
const tpl = (id: number, model: string, display: string) => ({ id, model, type: 'عرضي', display_type: display, size: '900X300', image: 'img' + id });
const sign = (id: number, region: number, regionName: string, t: any, over: any = {}) => ({
    id, template_id: t.id, city_id: 12, region_id: region, place: 'مكان ' + id, directions: 'اتجاه ' + id,
    panels_number: 1, faces_number: 1, latitudeX: 33.5, longitudeY: 36.3, is_booked: false, available_date_ranges: [],
    template: t, city: { id: 12, name: 'دمشق' }, region: { id: region, name: regionName },
    image: 's' + id, roadsign_code: 'TRB-' + id, ai_results: null, ...over,
});
const T91 = { ...tpl(91, 'TRB', 'physical'), size: '300X800' };
const T77 = { ...tpl(77, 'V', 'digital'), size: '100X200' };

const fake = (): AiGateway & { calls: any[] } => {
    const calls: any[] = [];
    return {
        calls,
        cities: async () => [{ id: 11, name: 'حلب' }, { id: 12, name: 'دمشق' }],
        regions: async () => [{ id: 135, name: 'نفق تروبيكانا', city_id: 12 }, { id: 153, name: 'المزة', city_id: 12 }],
        printings: async () => [{ id: 1, type: 'فلكس عاكس', price: 9 }, { id: 2, type: 'فلكس عادي', price: 7 }],
        templates: async () => [
            { id: 91, model: 'TRB', type: 'عرضي', display_type: 'physical', size: '300X800', advertising_space: 24 },
            { id: 77, model: 'V', type: 'جزرة', display_type: 'digital', size: '100X200', advertising_space: 2 },
        ],
        productTypes: async () => [1, 2],
        roadsigns: async (p) => {
            calls.push(p);
            // the real API returns only available signs; a week later one more sign is free
            let rows = [sign(1813, 135, 'نفق تروبيكانا', T91), sign(1785, 153, 'المزة', T91), sign(2001, 135, 'نفق تروبيكانا', T77)];
            if (p.start_date === '2026-11-10') rows.push(sign(1811, 135, 'نفق تروبيكانا', T91));
            if (p.region_id) rows = rows.filter((r) => r.region_id === +p.region_id);
            if (p.template_id) rows = rows.filter((r) => r.template_id === +p.template_id);
            return rows;
        },
        calculate: async (d) => {
            const n = d.roadsigns.length;
            return { amount: { total_price: 900 * n + 189 * n, total_advertising_price: 900 * n, total_printing_price: 189 * n, units: 3 * n,
                details: d.roadsigns.map((r: any) => ({ road_sign_id: r.road_sign_id, face_price: 300 })) } };
        },
    };
};

const cfg: AiConfig = { companyName: 'X', agentName: 'سلمى', currency: 'USD', productType: 1, printingId: 2, model: 'm', notes: '', contacts: { damascus: '+963 11 111', aleppo: '+963 21 222' }, productTypeLabels: {} };
const mkCtx = () => ({ known: new Map<number, any>(), shown: [], period: null });

describe('AI employee tools', () => {
    it('search returns compact signs and never invents audience data', async () => {
        const t = createTools({ cfg, data: fake(), ctx: mkCtx() });
        const r = await t.impl.search_signs({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04' });
        expect(r.total).toBe(3);
        expect(r.signs.every((s: any) => s.audience_data === undefined)).toBe(true);
    });

    it('price uses the official calculator with the printing default', async () => {
        const data = fake();
        const spy = jest.spyOn(data, 'calculate');
        const ctx = mkCtx();
        const t = createTools({ cfg, data, ctx });
        await t.impl.search_signs({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04' });
        const p = await t.impl.get_price({ sign_ids: [1813, 1785], start_date: '2026-11-03', end_date: '2026-12-04' });
        expect(p.total_price).toBe(2178);
        expect(spy.mock.calls[0][0]).toMatchObject({ printing_id: 2, product_type: 1, is_extend: 0 });
    });

    it('alternatives: other template, other region, shifted dates, budget filter', async () => {
        const t = createTools({ cfg, data: fake(), ctx: mkCtx() });
        const base = { city_id: 12, start_date: '2099-11-03', end_date: '2099-12-04', region_id: 135, template_id: 91 };
        const a = await t.impl.suggest_alternatives(base);
        expect(a.other_template_same_region.examples[0].template.display).toBe('digital');
        expect(a.other_region_same_template.examples[0].region).toBe('المزة');
        expect(a.other_template_same_region.examples[0].price).toBeGreaterThan(0);
        const cheap = await t.impl.suggest_alternatives({ ...base, max_price: 1 });
        expect(cheap.other_template_same_region).toBeUndefined();
    });

    it('present_signs shows nothing when the search had no matching results', async () => {
        const ctx = mkCtx();
        const t = createTools({ cfg, data: fake(), ctx });
        await t.impl.search_signs({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04' }); // known signs exist
        const none = await t.impl.search_signs({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04', region_id: 999 });
        expect(none.error).toBe('invalid_region_id'); // an id that is not in our DB is refused
        const r = await t.impl.present_signs({ sign_ids: [1813, 1785], start_date: '2026-11-03', end_date: '2026-12-04' });
        expect(r.displayed).toBe(0);
    });

    it('find_region tolerates spelling variants and does not guess', async () => {
        const data = fake();
        data.regions = async () => [
            { id: 1, name: 'الجميلية', city_id: 11 }, { id: 2, name: 'العزيزية', city_id: 11 },
            { id: 3, name: 'المزة', city_id: 12 }, { id: 4, name: 'المالكي', city_id: 12 },
        ];
        const t = createTools({ cfg, data, ctx: mkCtx() });
        for (const q of ['جميلية', 'جمايلية', 'جمالية', 'بالجميلية', 'حي الجميليه']) {
            const r = await t.impl.find_region({ name: q, city_id: 11 });
            expect(r.matches[0].id).toBe(1);
            expect(r.confident).toBe(true);
        }
        expect((await t.impl.find_region({ name: 'xyz بلا', city_id: 11 })).found).toBe(false);
        expect((await t.impl.find_region({ name: 'المزة', city_id: 11 })).in_other_city[0].id).toBe(3);
    });

    it('find_region finds a region inside a whole sentence and detects the city', async () => {
        const data = fake();
        data.regions = async () => [
            { id: 1, name: 'الجميلية', city_id: 11 }, { id: 2, name: 'العزيزية', city_id: 11 },
            { id: 3, name: 'المزة', city_id: 12 }, { id: 5, name: 'الجميلية', city_id: 99 },
        ];
        const t = createTools({ cfg, data, ctx: mkCtx() });
        const r = await t.impl.find_region({ name: 'بدي لوحات بجمايلية بحلب حجم صغير' });
        expect(r.matches[0].name).toBe('الجميلية');
        expect(r.matches[0].city_id).toBe(11);
        expect(r.matches[0].city).toBe('حلب');
        // missing region: hands back the real list instead of a bare "not found"
        const none = await t.impl.find_region({ name: 'منطقة وهمية', city_id: 11 });
        expect(none.found).toBe(false);
        expect(none.available_regions).toEqual(['الجميلية', 'العزيزية']);
    });

    it('list_sizes only returns sizes that exist, derived from width x height', async () => {
        const t = createTools({ cfg, data: fake(), ctx: mkCtx() });
        const r = await t.impl.list_sizes({});
        expect(r.available_sizes.map((g: any) => g.size_class)).toEqual(['small', 'large']);
        expect(r.missing_sizes).toEqual(['متوسط', 'ضخم']);
        expect(r.available_sizes[1].models[0]).toMatchObject({ model: 'TRB', width_m: 8, height_m: 3, area_m2: 24 });
    });

    it('size_class filters signs by real dimensions', async () => {
        const t = createTools({ cfg, data: fake(), ctx: mkCtx() });
        const small = await t.impl.search_signs({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04', size_class: 'small' });
        expect(small.signs.map((s: any) => s.id)).toEqual([2001]);
        expect((await t.impl.search_signs({ city_id: 12, start_date: 'a', end_date: 'b', size_class: 'medium' })).total).toBe(0);
    });

    it('get_quote refuses to price until the fixed questions are answered', async () => {
        const data = fake();
        const spy = jest.spyOn(data, 'calculate');
        const t = createTools({ cfg, data, ctx: mkCtx() });
        const r = await t.impl.get_quote({ city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04', size_class: 'large' });
        expect(r.ready).toBe(false);
        expect(r.missing.length).toBe(3); // printing, product type, company
        expect(spy).not.toHaveBeenCalled();
    });

    it('get_quote -> official price per sign, then a free WhatsApp link built server-side', async () => {
        const data = fake();
        const ctx: any = mkCtx();
        const t = createTools({ cfg, data, ctx });
        const q = await t.impl.get_quote({
            city_id: 12, region_id: 135, size_class: 'large', start_date: '2026-11-03', end_date: '2026-12-04',
            printing_id: 2, product_type: 1, company_name: 'مطعم الشام',
        });
        expect(q.ready).toBe(true);
        expect(q.by_size.map((g: any) => g.size_class)).toEqual(['large']);
        expect(q.by_size[0].signs[0]).toMatchObject({ code: 'TRB-1813', region: 'نفق تروبيكانا', width_m: 8, height_m: 3, price: 1089 });
        expect(ctx.shown.length).toBe(1);

        const w = await t.impl.whatsapp_link({ sign_ids: [1813], customer_name: 'أحمد' });
        expect(w.created).toBe(true);
        expect(ctx.whatsapp.phone).toBe('+963 11 111'); // city 12 = دمشق -> Damascus office
        expect(ctx.whatsapp.url).toMatch(/^https:\/\/wa\.me\/96311111\?text=/);
        expect(ctx.whatsapp.text).toContain('مطعم الشام');
        expect(ctx.whatsapp.text).toContain('1089');
        expect(ctx.whatsapp.text).toContain('2026-11-03');
    });

    it('size classes follow the company definition (area = width x height)', () => {
        const cls = (z: string) => describeSize({ size: z })!.size_class;
        expect(cls('1X2')).toBe('small');      // 2 m2
        expect(cls('3X1')).toBe('small');      // 3 m2
        expect(cls('2X3')).toBe('medium');     // 6 m2
        expect(cls('200X400')).toBe('medium'); // 8 m2, cm -> m
        expect(cls('3*8')).toBe('large');      // 24 m2
        expect(cls('300X800')).toBe('large');
        expect(cls('400X1000')).toBe('huge');  // 40 m2
    });

    it('get_quote without a size lists ALL free signs of the region, grouped by size with dimensions and price', async () => {
        const ctx: any = mkCtx();
        const t = createTools({ cfg, data: fake(), ctx });
        const q = await t.impl.get_quote({
            city_id: 12, region_id: 135, start_date: '2026-11-03', end_date: '2026-12-04',
            printing_id: 2, product_type: 1, company_name: 'X',
        });
        expect(q.available_total).toBe(2);
        expect(q.by_size.map((g: any) => g.size_label)).toEqual(['صغير', 'كبير']); // smallest first
        expect(q.by_size[0].signs[0]).toMatchObject({ id: 2001, width_m: 2, height_m: 1, area_m2: 2, price: 1089 });
        expect(ctx.shown.map((x: any) => x.id)).toEqual([2001, 1813]);
    });

    // Real Aleppo data: الحمدانية (200), الحمدانية - دوار الاطفائية (196), التلل (180).
    const aleppo = () => {
        const d = fake();
        const EV = { id: 5, model: 'EV', type: 'جزرة', display_type: 'physical', size: '210X120' };
        const L = { id: 6, model: 'L', type: 'عرضي', display_type: 'physical', size: '300X150' };
        const XL2 = { id: 7, model: 'XL2', type: 'عرضي', display_type: 'physical', size: '500X250' };
        const a = (id: number, r: number, rn: string, t: any, place: string, dir: string) =>
            sign(id, r, rn, t, { city_id: 11, city: { id: 11, name: 'حلب' }, place, directions: dir });
        d.regions = async () => [
            { id: 200, name: 'الحمدانية', city_id: 11 }, { id: 196, name: 'الحمدانية - دوار الاطفائية', city_id: 11 },
            { id: 180, name: 'التلل', city_id: 11 }, { id: 153, name: 'المزة', city_id: 12 },
        ];
        d.roadsigns = async (p) => {
            let rows = [
                a(1970, 200, 'الحمدانية', XL2, 'مثلث مدخل الحي الاول', 'للقادم من الحي الاول'),
                a(1845, 200, 'الحمدانية', L, 'امام مدرسة الكمال الخاصة', 'عكس اتجاه السير'),
                a(1842, 196, 'الحمدانية - دوار الاطفائية', L, 'على دوار الاطفائية', 'على دوار الاطفائية'),
                a(1764, 196, 'الحمدانية - دوار الاطفائية', EV, 'على الدوار', 'للقادم من الحي الاول'),
                a(1468, 180, 'التلل', EV, 'مدخل التلل', 'طلعة التلل'),
            ];
            if (p.region_id) rows = rows.filter((r) => r.region_id === +p.region_id);
            return rows;
        };
        return d;
    };
    const dates = { city_id: 11, start_date: '2026-12-15', end_date: '2026-12-29' };

    it('region is resolved by name on the server: الحمدانية never returns التلل signs', async () => {
        const ctx: any = { ...mkCtx(), userText: 'طيب عطيني شو عندي لوحات ممكن آخدها بالحمدانية' };
        const t = createTools({ cfg, data: aleppo(), ctx });
        const r = await t.impl.search_signs({ ...dates, region: 'بالحمدانية' });
        expect(r.region).toBe('الحمدانية');
        expect(r.signs.map((s: any) => s.id).sort()).toEqual([1845, 1970]);
        expect(r.signs.find((s: any) => s.id === 1970).size_m).toBe('5×2.5 م');
        expect(r.related_regions).toEqual(['الحمدانية - دوار الاطفائية']);
        // a guessed id from another city/region is refused instead of silently searching it
        expect((await t.impl.search_signs({ ...dates, region_id: 153 })).error).toBe('invalid_region_id');
        // the name wins over a wrong id
        expect((await t.impl.search_signs({ ...dates, region: 'الحمدانية', region_id: 180 })).region).toBe('الحمدانية');
    });

    it('a size filter the customer never asked for is ignored (all sizes of the region are listed)', async () => {
        const ctx: any = { ...mkCtx(), userText: 'بدي بالحمدانية دوار الإطفائية' };
        const t = createTools({ cfg, data: aleppo(), ctx });
        const r = await t.impl.search_signs({ ...dates, region: 'الحمدانية دوار الإطفائية', size_class: 'small' });
        expect(r.region).toBe('الحمدانية - دوار الاطفائية');
        expect(r.size_filter_ignored).toBeDefined();
        expect(r.signs.map((s: any) => s.size_m).sort()).toEqual(['2.1×1.2 م', '3×1.5 م']);
        // when the customer did ask for a size, other sizes in the same region are reported
        ctx.userText = 'بدي لوحة صغيرة بدوار الاطفائية';
        const small = await t.impl.search_signs({ ...dates, region: 'دوار الاطفائية', size_class: 'small' });
        expect(small.signs.map((s: any) => s.id)).toEqual([1764]);
        expect(small.other_sizes_here).toEqual({ 'متوسط': 1 });
    });

    it('unknown or ambiguous region names are reported, never replaced by another region', async () => {
        const t = createTools({ cfg, data: aleppo(), ctx: mkCtx() });
        const r = await t.impl.search_signs({ ...dates, region: 'منطقة وهمية' });
        expect(r.error).toBe('region_not_found');
        expect(r.available_regions).toContain('الحمدانية');
    });

    it('status helper', () => {
        expect(signStatus({ is_booked: false })).toBe('free');
        expect(signStatus({ is_booked: true, available_date_ranges: [] })).toBe('booked');
        expect(signStatus({ is_booked: true, available_date_ranges: [1] })).toBe('partial');
    });
});

describe('agent loop', () => {
    it('tools -> present_signs -> reply with priced cards (unknown ids dropped)', async () => {
        const script: any[] = [
            [{ n: 'list_cities', a: {} }],
            [{ n: 'search_signs', a: { city_id: 12, start_date: '2026-11-03', end_date: '2026-12-04' } }],
            [{ n: 'present_signs', a: { sign_ids: [1813, 9999], start_date: '2026-11-03', end_date: '2026-12-04' } }],
            'لقيتلك لوحة ممتازة',
        ];
        let i = 0;
        const client = { chat: { completions: { create: async () => {
            const s = script[i++];
            return { choices: [{ message: typeof s === 'string' ? { role: 'assistant', content: s }
                : { role: 'assistant', content: null, tool_calls: s.map((c: any, k: number) => ({ id: `c${i}${k}`, type: 'function', function: { name: c.n, arguments: JSON.stringify(c.a) } })) } }] };
        } } } };
        const out = await runAgent({ client, cfg, data: fake(), session: { t: 0, messages: [], ctx: mkCtx() }, userMessage: 'بدي لوحة بدمشق', today: '2026-11-04' });
        expect(out.reply).toBe('لقيتلك لوحة ممتازة');
        expect(out.signs.map((s: any) => s.id)).toEqual([1813]);
        expect(out.signs[0].price).toBe(1089);
        expect(out.signs[0].currency).toBe('USD');
        expect(out.period).toEqual({ start_date: '2026-11-03', end_date: '2026-12-04' });
    });

    it('a failing data source becomes a tool error, never fake data', async () => {
        const data = fake();
        data.roadsigns = async () => { throw new Error('boom'); };
        const t = createTools({ cfg, data, ctx: mkCtx() });
        await expect(t.impl.search_signs({ city_id: 12, start_date: 'a', end_date: 'b' })).rejects.toThrow('boom');
    });
});
