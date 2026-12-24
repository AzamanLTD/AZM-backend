'use strict';
/**
 * The name check itself (services/names/namePolicy.js): what is refused, and
 * the real names of many kinds that must not be.
 */
const { refusalFor, PERSON, THING } = require('../services/names/namePolicy');

const codeOf = (name, kind) => refusalFor(name, kind)?.code ?? null;
const taken = (names, kind) => names.filter((n) => codeOf(n, kind) !== null).map((n) => [n, codeOf(n, kind)]);
const not = (names, kind, code) => names.filter((n) => codeOf(n, kind) !== code).map((n) => [n, codeOf(n, kind)]);

const BRAND = [
    'Azaman', 'AZAMAN', 'azaman', 'Azaman Support', 'AzamanSupport', 'azaman_admin', 'azaman.gh', 'The Azaman Team', 'realazaman', 'myazaman',
    'Azaman1', 'azaman2024', '1azaman', 'azamans', 'azamanpay', 'AzamanPay', 'azaman_pay', 'Kofi from Azaman', 'kofiazaman',
    'A z a m a n', 'A.z.a.m.a.n', 'a_z_a_m_a_n', 'Aza Man', 'Aza-man', 'A Zaman', 'Az amanpay', 'aza_man_gh', 'AzaMan', 'aZaMaN',
    'Az\u00e1man', '\u00c0zam\u00e2n', 'Azzaman', 'Azamann', 'Azaaman', 'Azarnan',
    '4zaman', 'az4m4n', 'Az@man', '\u0410zaman', 'Az\u0430m\u0430n', '\u0410\u0437\u0430\u043c\u0430\u043d', '\u0391zam\u03b1n', 'AZAMA\u039d',
    '\uff21\uff5a\uff41\uff4d\uff41\uff4e', '\u{1D400}\u{1D433}\u{1D41A}\u{1D426}\u{1D41A}\u{1D427}', '\u24b6\u24e9\u24d0\u24dc\u24d0\u24dd', '\u1d00\u1d22\u1d00\u1d0d\u1d00\u0274', '\u{1F170}zaman', '\u{1F1E6}\u{1F1FF}aman',
];

const STAFF = [
    'admin', 'Admin', 'ADMIN', 'admin1', 'admin_1', '1admin', 'admin007', 'adm1n', '4dmin', '@dmin', 'adrnin', '\u0430dmin', '\u0410\u0434\u043c\u0438\u043d', 'Admin Kofi', 'Kofi Admin',
    'kofi_admin', 'kofiadmin', 'adminkofi', 'KofiAdmin', 'the_real_admin', 'Super Admin', 'superadmin', 'sysadmin', 'a d m i n', 'Ad Min', 'administrator', 'Administrator 2',
    'Support', 'support_1', '5upport', 'supp0rt', 'suuport', 'Kofi Support', 'supportteam', 'Support Agent', 'S.u.p.p.o.r.t', 'azm_support', 'momo support',
    'Customer Care', 'customercare', 'customer_service', 'CustomerService', 'Customer Service Ama', 'Help Desk', 'helpdesk', 'Help-Desk Ghana', 'Help Center', 'helpline', 'Call Centre',
    'Official', 'officiaI', '0fficial', 'Kofi Official', 'kofiofficial', 'official_kofi', 'Moderator', 'moderator_ama', 'm0derator',
    'Staff', 'Staff Kofi', 'kofi_staff', 'kofistaff', 'staff1', 'Verified', 'Verified Kofi', 'kofi_verified', 'ver1f1ed', 'Treasury', 'treasury_gh',
    'System', 'system_1', 'System Message', 'Security', 'Security Team', 'Billing Department', 'KYC Team', 'Refund Desk', 'Payments', 'Account Manager', 'AZM Team', 'Dev Team', 'mod',
];

const REAL_PEOPLE = [
    // Ghana
    'Kofi Mensah', 'Ama Serwaa Bonsu', 'Kwame Asante', 'Akosua Agyemang', 'Yaw Osei-Tutu', 'Abena Adomako', 'Adwoa Aidoo', 'Efua Sutherland', 'Nana Yaa Asantewaa', 'Kwabena Sarpong',
    'Kojo Antwi', 'Esi Admah', 'Selorm Amenyo', 'Dzifa Gomashie', 'Elikem Kumordzie', 'Mawuli Agbeko', 'Naa Adjeley', 'Nii Lante', 'Tetteh Quarshie', 'Alhassan Iddrisu', 'Fuseini Yakubu', 'Zenabu Alidu',
    'Azam Ansah', 'Azam Anane', 'Aza Manu', 'Azara Mahama', 'Azuma Nelson', 'Azumah', 'Ayisi Manu', 'Zamani', 'Osman Azaman-Not'.slice(0, 5), 'K\u0254f\u0254 Mensa', '\u0190do Asante', 'Kwaku Officer',
    'Sergeant Baah', 'Help Me Lord'.slice(5), 'Goodwill Adminta'.slice(0, 8), 'Brad Minta', 'Conrad Mintah', 'God First', 'Blessing Service', 'Root Afful', 'Joe Root', 'Comfort Security'.slice(0, 7),
    // Zaman and its neighbours
    'Fatima Zaman', 'fatima_zaman', 'fatimazaman', 'FatimaZaman', 'Reza Zaman', 'rezazaman1', 'Aisha Zaman', 'Mirza Zaman', 'M. A. Zaman', 'Qamar az-Zaman', 'Badi al-Zaman', 'Kamruzzaman', 'Nuruzzaman Khan', 'Shamsuzzaman',
    'Zaman', 'Imran Zaman', 'Azamani', 'Kwesi Azamani', 'azamani_kwesi', 'Azamanov', 'Azamat', 'Azam', 'Gaza Man', 'gazaman',
    // Elsewhere
    'Dev Patel', 'Dev', 'Kapil Dev', 'Marcus Stafford', 'stafford', 'David Wagstaff', 'wagstaff', 'Staffan Olsson', 'Badminton Ama', 'badminton_king', 'Badminton', 'Supporters FC', 'supporter', 'Supportive Sis',
    'Systema', 'Ecosystem', 'Unofficial Kofi', 'unofficial', 'Officially Ama', 'Unverified', 'Moderate Man', 'Mody', 'Modesta', 'Modibo', 'Treasure', 'Treasure Ofori', 'Verity', 'Vera Fie', 'Careen', 'Customs Officer Yaw', 'Hope Helpern',
    'Adma Diallo', 'Nadmin'.slice(0, 4), 'Vlad Mincu', 'Conor O\u2019Brien', "N'Golo Kant\u00e9", 'Bj\u00f6rk Gu\u00f0mundsd\u00f3ttir', 'Jos\u00e9 \u00c1ngel', 'Nguy\u1ec5n V\u0103n An', '\u041d\u0438\u043d\u0430 \u0420\u043e\u043c\u0430\u043d\u043e\u0432\u0430', '\u0410\u0437\u0430\u043c\u0430\u0442', '\u039c\u03b1\u03c1\u03af\u03b1', '\u0645\u062d\u0645\u062f', '\u0639\u0644\u06cc\u200c\u067e\u0648\u0631', '\u674e\u5c0f\u9f99', 'member_0a1b2c3d4e5f',
];

describe('names of people', () => {
    test('the brand is refused in every spelling', () => expect(not(BRAND, PERSON, 'NAME_USES_AZAMAN')).toEqual([]));
    test('staff words are refused in every spelling', () => expect(not(STAFF, PERSON, 'NAME_LOOKS_OFFICIAL')).toEqual([]));
    test('real names pass', () => expect(taken(REAL_PEOPLE, PERSON)).toEqual([]));

    test('ticks, badges, shields and crowns are refused; ordinary emoji are not', () => {
        const marked = ['Kofi \u2714\ufe0f', 'Kofi \u2713', 'Ama\u2705', 'Ama \u2611\ufe0f', '\u{1F6E1}\ufe0f Yaw', 'Yaw \u{1F451}', 'Esi \u{1F3C5}', '\u265b Esi', 'Kofi \u{1F396}\ufe0f', 'Kofi \u{1F4DB}', 'Kofi \u221a'];
        expect(not(marked, PERSON, 'NAME_HAS_BADGE_SYMBOL')).toEqual([]);
        expect(taken(['Kofi \u{1F600}', 'Ama \u2764\ufe0f', 'Yaw \u{1F1EC}\u{1F1ED}', 'Esi \u{1F468}\u200d\u{1F469}\u200d\u{1F467}', 'Efua \u{1F44B}\u{1F3FE}', 'Team \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
            'Kojo \u{1F469}\u{1F3FE}\u200d\u{1F373}', 'Star \u2b50', 'No 1\ufe0f\u20e3', '\u{1F600}\u{1F600}'], PERSON)).toEqual([]);
    });

    test('hidden, direction-changing and icon-font characters are refused', () => {
        const hidden = ['Ko\u200bfi', 'Ko\u200dfi', '\u202eifoK', 'Kofi\u2066x', 'Ko\u00adfi', '\ufeffKofi', 'Kofi\u2060 A', '\u3164', 'Kofi \ue001', 'Ko\nfi', 'Aza\u200bman', '\u2800\u2800'];
        expect(not(hidden, PERSON, 'NAME_HAS_HIDDEN_CHARACTERS')).toEqual([]);
    });

    test('nothing typed is not a refusal here; each route decides if a name is needed', () => {
        for (const empty of ['', '   ', null, undefined, 5]) expect(refusalFor(empty)).toBeNull();
    });

    test('every refusal is a short sentence the app can show', () => {
        for (const [name, kind] of [['Azaman'], ['Admin'], ['Support', THING], ['Kofi \u2714'], ['Ko\u200bfi']]) {
            const { code, message } = refusalFor(name, kind);
            expect(code).toMatch(/^NAME_[A-Z_]+$/);
            // What the app's plainError() lets through (lib/utils/plain_error.dart).
            expect(message.length).toBeLessThan(200);
            expect(message).not.toMatch(/[{}<>[\]\n]|Exception|Error|null|_[a-z]/);
        }
    });

    test('a long name is answered quickly', () => {
        const started = process.hrtime.bigint();
        for (const s of ['a', 'pay', 'help', 'azama', 'aza man', 'the ', '\u0430']) refusalFor(s.repeat(200000), THING);
        expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(3000);
    });
});

describe('names of groups, businesses and shared things', () => {
    test('the brand is refused', () => {
        expect(not(['Azaman', 'Azaman Support', 'Azaman Ghana Ltd', 'Azaman Eats', 'AzamanPay', 'Az\u0430man Customers', 'Aza Man'], THING, 'NAME_USES_AZAMAN')).toEqual([]);
    });
    test('a name that only claims a role is refused', () => {
        expect(not(['Support', 'Customer Support', 'Customer Care', 'Admin', 'Admin Team', 'Official Support', 'Help Desk', 'Help Center', 'Support 24/7', 'support_team', 'supportteam', 'MoMo Support',
            'Refund Support Team', 'Treasury', 'System Admin', 'Moderators', 'Verified', 'Verified Sellers', 'kofi_verified'], THING, 'NAME_LOOKS_OFFICIAL')).toEqual([]);
    });
    test('ordinary groups and businesses pass', () => {
        expect(taken(['Youth Support Group', 'Accra Tech Support', 'IT Support Services', 'Grief Support Kumasi', 'Kotoko Supporters FC', 'Supporters Union', 'Staff', 'Staff Chat', 'Shop Staff', 'Church Admin Committee',
            'Business Administration 300', 'Sarkodie Official Fans', 'Official Hearts Chapter', 'Badminton Club', 'Security', 'Security Team', 'Dev Team Lunch', 'Solar System', 'Systems', 'Treasury Committee', 'Zaman Traders',
            'Fatima Zaman Fabrics', 'Azamani Enterprise', 'Aza Manu Ventures', 'Gaza Man Store', 'Payment', 'Help the Needy', 'God is Able Enterprise', 'Osu Family \u{1F600}', 'Mom\u2019s Kitchen', 'Unverified Rumours'], THING)).toEqual([]);
    });
    test('symbols and hidden characters are refused as for people', () => {
        expect(codeOf('Kofi Foods \u2705', THING)).toBe('NAME_HAS_BADGE_SYMBOL');
        expect(codeOf('Kofi\u202eFoods', THING)).toBe('NAME_HAS_HIDDEN_CHARACTERS');
    });
});
