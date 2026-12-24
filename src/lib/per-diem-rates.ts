import type { TripRateSnapshot } from '@/types';

/**
 * Finnish Tax Administration (Vero) tax-exempt per-diem allowances for business
 * travel, by calendar year. This module is the single source of truth for the
 * euro amounts; `src/lib/per-diem-utils.ts` is the pure engine that applies
 * them to a trip's day list.
 *
 * Sources: decision VH/6575/00.01.00/2025 (2026) and decision 929/2026 (2027,
 * finlex.fi/fi/lainsaadanto/saadoskokoelma/2026/929), which "is applicable to
 * business travel or part thereof taking place in 2027".
 *
 * Adding a year: add it to `PER_DIEM_YEARS`, `BASE_RATES` and every country row.
 */
export const PER_DIEM_YEARS = [2026, 2027] as const;
export type PerDiemYear = (typeof PER_DIEM_YEARS)[number];

export const DOMESTIC_COUNTRY_CODE = 'FI';

/** §12 domestic amounts and §13 "any other country, not specified above". */
const BASE_RATES: Record<PerDiemYear, { domesticFull: number; domesticPartial: number; defaultForeign: number }> = {
  2026: { domesticFull: 54, domesticPartial: 25, defaultForeign: 52 },
  2027: { domesticFull: 55, domesticPartial: 25, defaultForeign: 54 },
};

export type PerDiemCountry = { code: string; name: string } & Record<PerDiemYear, number>;

// Foreign per-diem amounts (§13), taken verbatim from vero.fi's English tables;
// sub-region rows (e.g. "London and Edinburgh") are standalone entries as in the
// official table. The 2027 column was reconciled with the Finnish text on finlex.fi.
export const PER_DIEM_COUNTRIES: PerDiemCountry[] = [
  { code: 'afghanistan', name: "Afghanistan", 2026: 58, 2027: 57 },
  { code: 'albania', name: "Albania", 2026: 93, 2027: 99 },
  { code: 'algeria', name: "Algeria", 2026: 79, 2027: 79 },
  { code: 'andorra', name: "Andorra", 2026: 66, 2027: 69 },
  { code: 'angola', name: "Angola", 2026: 80, 2027: 97 },
  { code: 'antiqua-and-barbuda', name: "Antiqua and Barbuda", 2026: 92, 2027: 94 },
  { code: 'argentina', name: "Argentina", 2026: 43, 2027: 51 },
  { code: 'armenia', name: "Armenia", 2026: 59, 2027: 64 },
  { code: 'aruba', name: "Aruba", 2026: 66, 2027: 68 },
  { code: 'australia', name: "Australia", 2026: 72, 2027: 82 },
  { code: 'austria', name: "Austria", 2026: 85, 2027: 88 },
  { code: 'azerbaidzhan', name: "Azerbaidzhan", 2026: 69, 2027: 74 },
  { code: 'azores', name: "Azores", 2026: 72, 2027: 75 },
  { code: 'bahamas', name: "Bahamas", 2026: 85, 2027: 86 },
  { code: 'bahrain', name: "Bahrain", 2026: 73, 2027: 74 },
  { code: 'bangladesh', name: "Bangladesh", 2026: 57, 2027: 62 },
  { code: 'barbados', name: "Barbados", 2026: 75, 2027: 77 },
  { code: 'belarus', name: "Belarus", 2026: 49, 2027: 58 },
  { code: 'belgium', name: "Belgium", 2026: 81, 2027: 83 },
  { code: 'belize', name: "Belize", 2026: 50, 2027: 51 },
  { code: 'benin', name: "Benin", 2026: 48, 2027: 47 },
  { code: 'bermuda', name: "Bermuda", 2026: 86, 2027: 88 },
  { code: 'bhutan', name: "Bhutan", 2026: 35, 2027: 34 },
  { code: 'bolivia', name: "Bolivia", 2026: 57, 2027: 41 },
  { code: 'bosnia-and-hercegovina', name: "Bosnia and Hercegovina", 2026: 64, 2027: 68 },
  { code: 'botswana', name: "Botswana", 2026: 44, 2027: 44 },
  { code: 'brazil', name: "Brazil", 2026: 72, 2027: 80 },
  { code: 'brunei', name: "Brunei", 2026: 43, 2027: 43 },
  { code: 'bulgaria', name: "Bulgaria", 2026: 69, 2027: 74 },
  { code: 'burkina-faso', name: "Burkina Faso", 2026: 32, 2027: 32 },
  { code: 'burundi', name: "Burundi", 2026: 62, 2027: 69 },
  { code: 'cambodia', name: "Cambodia", 2026: 65, 2027: 69 },
  { code: 'cameroon', name: "Cameroon", 2026: 65, 2027: 66 },
  { code: 'canada', name: "Canada", 2026: 76, 2027: 78 },
  { code: 'canary-islands', name: "Canary Islands", 2026: 75, 2027: 77 },
  { code: 'cape-verde', name: "Cape Verde", 2026: 46, 2027: 47 },
  { code: 'central-african-republic', name: "Central African Republic", 2026: 104, 2027: 105 },
  { code: 'chad', name: "Chad", 2026: 50, 2027: 49 },
  { code: 'chile', name: "Chile", 2026: 52, 2027: 58 },
  { code: 'china', name: "China", 2026: 69, 2027: 75 },
  { code: 'hong-kong', name: "Hong Kong", 2026: 79, 2027: 81 },
  { code: 'colombia', name: "Colombia", 2026: 63, 2027: 71 },
  { code: 'comoros', name: "Comoros", 2026: 48, 2027: 48 },
  { code: 'congo-congo-brazzaville', name: "Congo (Congo-Brazzaville)", 2026: 70, 2027: 72 },
  { code: 'congo-democratic-republic-of-congo-kinshasa', name: "Congo, Democratic Republic of(Congo-Kinshasa)", 2026: 58, 2027: 68 },
  { code: 'cook-islands', name: "Cook Islands", 2026: 67, 2027: 68 },
  { code: 'costa-rica', name: "Costa Rica", 2026: 62, 2027: 71 },
  { code: 'c-ocirc-te-d-rsquo-ivoire-ivory-coast', name: "Côte d’Ivoire, Ivory Coast", 2026: 86, 2027: 87 },
  { code: 'croatia', name: "Croatia", 2026: 74, 2027: 77 },
  { code: 'cuba', name: "Cuba", 2026: 70, 2027: 81 },
  { code: 'cura-ccedil-ao', name: "Curaçao", 2026: 55, 2027: 57 },
  { code: 'cyprus', name: "Cyprus", 2026: 65, 2027: 67 },
  { code: 'czech-republic', name: "Czech Republic", 2026: 94, 2027: 96 },
  { code: 'denmark', name: "Denmark", 2026: 82, 2027: 83 },
  { code: 'djibouti', name: "Djibouti", 2026: 79, 2027: 82 },
  { code: 'dominica', name: "Dominica", 2026: 59, 2027: 61 },
  { code: 'dominican-republic', name: "Dominican Republic", 2026: 48, 2027: 54 },
  { code: 'east-timor', name: "East Timor", 2026: 43, 2027: 48 },
  { code: 'ecuador', name: "Ecuador", 2026: 59, 2027: 61 },
  { code: 'egypt', name: "Egypt", 2026: 55, 2027: 62 },
  { code: 'el-salvador', name: "El Salvador", 2026: 55, 2027: 57 },
  { code: 'eritrea', name: "Eritrea", 2026: 100, 2027: 110 },
  { code: 'estonia', name: "Estonia", 2026: 82, 2027: 85 },
  { code: 'eswatini', name: "Eswatini", 2026: 39, 2027: 44 },
  { code: 'ethiopia', name: "Ethiopia", 2026: 39, 2027: 38 },
  { code: 'faroe-islands', name: "Faroe Islands", 2026: 64, 2027: 65 },
  { code: 'fiji', name: "Fiji", 2026: 50, 2027: 56 },
  { code: 'france', name: "France", 2026: 80, 2027: 82 },
  { code: 'gabon', name: "Gabon", 2026: 97, 2027: 99 },
  { code: 'gambia', name: "Gambia", 2026: 43, 2027: 48 },
  { code: 'georgia', name: "Georgia", 2026: 46, 2027: 51 },
  { code: 'germany', name: "Germany", 2026: 78, 2027: 80 },
  { code: 'ghana', name: "Ghana", 2026: 49, 2027: 52 },
  { code: 'greece', name: "Greece", 2026: 72, 2027: 75 },
  { code: 'greenland', name: "Greenland", 2026: 65, 2027: 66 },
  { code: 'grenada', name: "Grenada", 2026: 70, 2027: 71 },
  { code: 'guadeloupe', name: "Guadeloupe", 2026: 55, 2027: 56 },
  { code: 'guatemala', name: "Guatemala", 2026: 75, 2027: 78 },
  { code: 'guinea', name: "Guinea", 2026: 83, 2027: 87 },
  { code: 'guinea-bissau', name: "Guinea-Bissau", 2026: 46, 2027: 44 },
  { code: 'guyana', name: "Guyana", 2026: 50, 2027: 53 },
  { code: 'haiti', name: "Haiti", 2026: 98, 2027: 119 },
  { code: 'honduras', name: "Honduras", 2026: 55, 2027: 57 },
  { code: 'hungary', name: "Hungary", 2026: 72, 2027: 80 },
  { code: 'iceland', name: "Iceland", 2026: 102, 2027: 109 },
  { code: 'india', name: "India", 2026: 57, 2027: 55 },
  { code: 'indonesia', name: "Indonesia", 2026: 52, 2027: 49 },
  { code: 'iran', name: "Iran", 2026: 134, 2027: 118 },
  { code: 'iraq', name: "Iraq", 2026: 67, 2027: 69 },
  { code: 'ireland', name: "Ireland", 2026: 81, 2027: 83 },
  { code: 'israel', name: "Israel", 2026: 97, 2027: 114 },
  { code: 'italy', name: "Italy", 2026: 78, 2027: 80 },
  { code: 'ivory-coast-c-ocirc-te-d-rsquo-ivoire', name: "Ivory Coast, Côte d’Ivoire", 2026: 86, 2027: 87 },
  { code: 'jamaica', name: "Jamaica", 2026: 59, 2027: 65 },
  { code: 'japan', name: "Japan", 2026: 64, 2027: 61 },
  { code: 'jordania', name: "Jordania", 2026: 85, 2027: 89 },
  { code: 'kazakhstan', name: "Kazakhstan", 2026: 57, 2027: 62 },
  { code: 'kenya', name: "Kenya", 2026: 79, 2027: 85 },
  { code: 'korea-democratic-people-srepublic-north-korea', name: "Korea, Democratic People'sRepublic (North Korea)", 2026: 64, 2027: 64 },
  { code: 'korea-republic-of-south-korea', name: "Korea,Republic of (South Korea)", 2026: 78, 2027: 80 },
  { code: 'kosovo', name: "Kosovo", 2026: 62, 2027: 65 },
  { code: 'kuwait', name: "Kuwait", 2026: 82, 2027: 84 },
  { code: 'kyrgystan', name: "Kyrgystan", 2026: 43, 2027: 48 },
  { code: 'laos', name: "Laos", 2026: 35, 2027: 36 },
  { code: 'latvia', name: "Latvia", 2026: 76, 2027: 79 },
  { code: 'lebanon', name: "Lebanon", 2026: 103, 2027: 124 },
  { code: 'lesotho', name: "Lesotho", 2026: 37, 2027: 42 },
  { code: 'liberia', name: "Liberia", 2026: 61, 2027: 72 },
  { code: 'libya', name: "Libya", 2026: 44, 2027: 43 },
  { code: 'liechtenstein', name: "Liechtenstein", 2026: 81, 2027: 81 },
  { code: 'lithuania', name: "Lithuania", 2026: 75, 2027: 79 },
  { code: 'luxembourg', name: "Luxembourg", 2026: 81, 2027: 82 },
  { code: 'madagascar', name: "Madagascar", 2026: 48, 2027: 54 },
  { code: 'madeira', name: "Madeira", 2026: 71, 2027: 73 },
  { code: 'malawi', name: "Malawi", 2026: 75, 2027: 94 },
  { code: 'malaysia', name: "Malaysia", 2026: 53, 2027: 56 },
  { code: 'maldives', name: "Maldives", 2026: 66, 2027: 68 },
  { code: 'mali', name: "Mali", 2026: 53, 2027: 54 },
  { code: 'malta', name: "Malta", 2026: 74, 2027: 76 },
  { code: 'marshall-islands', name: "Marshall Islands", 2026: 67, 2027: 71 },
  { code: 'martinique', name: "Martinique", 2026: 57, 2027: 59 },
  { code: 'mauritania', name: "Mauritania", 2026: 46, 2027: 51 },
  { code: 'mauritius', name: "Mauritius", 2026: 49, 2027: 50 },
  { code: 'mexico', name: "Mexico", 2026: 74, 2027: 85 },
  { code: 'micronesia', name: "Micronesia", 2026: 60, 2027: 64 },
  { code: 'moldova', name: "Moldova", 2026: 81, 2027: 84 },
  { code: 'monaco', name: "Monaco", 2026: 92, 2027: 92 },
  { code: 'mongolia', name: "Mongolia", 2026: 31, 2027: 35 },
  { code: 'montenegro', name: "Montenegro", 2026: 71, 2027: 74 },
  { code: 'morocco', name: "Morocco", 2026: 75, 2027: 74 },
  { code: 'mozambique', name: "Mozambique", 2026: 52, 2027: 56 },
  { code: 'myanmar-formerly-burma', name: "Myanmar (formerly Burma)", 2026: 85, 2027: 109 },
  { code: 'namibia', name: "Namibia", 2026: 38, 2027: 44 },
  { code: 'nepal', name: "Nepal", 2026: 47, 2027: 46 },
  { code: 'netherlands', name: "Netherlands", 2026: 88, 2027: 91 },
  { code: 'new-zealand', name: "New Zealand", 2026: 72, 2027: 74 },
  { code: 'nicaragua', name: "Nicaragua", 2026: 48, 2027: 51 },
  { code: 'niger', name: "Niger", 2026: 43, 2027: 42 },
  { code: 'nigeria', name: "Nigeria", 2026: 32, 2027: 90 },
  { code: 'north-macedonia', name: "North Macedonia", 2026: 69, 2027: 72 },
  { code: 'norway', name: "Norway", 2026: 72, 2027: 80 },
  { code: 'oman', name: "Oman", 2026: 69, 2027: 72 },
  { code: 'pakistan', name: "Pakistan", 2026: 32, 2027: 37 },
  { code: 'palau', name: "Palau", 2026: 104, 2027: 104 },
  { code: 'palestinian-territory', name: "Palestinian territory", 2026: 120, 2027: 103 },
  { code: 'panama', name: "Panama", 2026: 57, 2027: 59 },
  { code: 'papua-new-guinea', name: "Papua New Guinea", 2026: 62, 2027: 60 },
  { code: 'paraguay', name: "Paraguay", 2026: 36, 2027: 45 },
  { code: 'peru', name: "Peru", 2026: 51, 2027: 57 },
  { code: 'philippines', name: "Philippines", 2026: 66, 2027: 66 },
  { code: 'poland', name: "Poland", 2026: 84, 2027: 86 },
  { code: 'portugal', name: "Portugal", 2026: 74, 2027: 76 },
  { code: 'puerto-rico', name: "Puerto Rico", 2026: 69, 2027: 73 },
  { code: 'qatar', name: "Qatar", 2026: 71, 2027: 74 },
  { code: 'romania', name: "Romania", 2026: 74, 2027: 79 },
  { code: 'russian-federation', name: "Russian Federation", 2026: 87, 2027: 89 },
  { code: 'moscow', name: "Moscow", 2026: 108, 2027: 110 },
  { code: 'st-petersburg', name: "St. Petersburg", 2026: 100, 2027: 101 },
  { code: 'rwanda', name: "Rwanda", 2026: 31, 2027: 35 },
  { code: 'saint-kitts-and-nevis', name: "Saint Kitts and Nevis", 2026: 62, 2027: 64 },
  { code: 'saint-lucia', name: "Saint Lucia", 2026: 80, 2027: 83 },
  { code: 'saint-vincent-and-the-grenadines', name: "Saint Vincent and the Grenadines", 2026: 84, 2027: 87 },
  { code: 'samoa', name: "Samoa", 2026: 58, 2027: 60 },
  { code: 'san-marino', name: "San Marino", 2026: 61, 2027: 63 },
  { code: 'sao-tome-and-principe', name: "Sao Tome and Principe", 2026: 132, 2027: 129 },
  { code: 'saudi-arabia', name: "Saudi Arabia", 2026: 75, 2027: 77 },
  { code: 'senegal', name: "Senegal", 2026: 58, 2027: 59 },
  { code: 'serbia', name: "Serbia", 2026: 82, 2027: 84 },
  { code: 'seychelles', name: "Seychelles", 2026: 71, 2027: 76 },
  { code: 'sierra-leone', name: "Sierra Leone", 2026: 58, 2027: 62 },
  { code: 'singapore', name: "Singapore", 2026: 79, 2027: 82 },
  { code: 'slovakia', name: "Slovakia", 2026: 85, 2027: 88 },
  { code: 'slovenia', name: "Slovenia", 2026: 75, 2027: 77 },
  { code: 'solomon-islands', name: "Solomon Islands", 2026: 64, 2027: 68 },
  { code: 'somalia', name: "Somalia", 2026: 87, 2027: 92 },
  { code: 'south-africa', name: "South Africa", 2026: 53, 2027: 61 },
  { code: 'south-sudan', name: "South Sudan", 2026: 134, 2027: 129 },
  { code: 'spain', name: "Spain", 2026: 78, 2027: 80 },
  { code: 'sri-lanka', name: "Sri Lanka", 2026: 29, 2027: 28 },
  { code: 'sudan', name: "Sudan", 2026: 134, 2027: 129 },
  { code: 'suriname', name: "Suriname", 2026: 85, 2027: 95 },
  { code: 'sweden', name: "Sweden", 2026: 70, 2027: 71 },
  { code: 'switzerland', name: "Switzerland", 2026: 95, 2027: 96 },
  { code: 'syria', name: "Syria", 2026: 86, 2027: 108 },
  { code: 'tadzhikistan', name: "Tadzhikistan", 2026: 40, 2027: 42 },
  { code: 'taiwan', name: "Taiwan", 2026: 69, 2027: 67 },
  { code: 'tanzania', name: "Tanzania", 2026: 51, 2027: 52 },
  { code: 'thailand', name: "Thailand", 2026: 63, 2027: 64 },
  { code: 'togo', name: "Togo", 2026: 63, 2027: 63 },
  { code: 'tonga', name: "Tonga", 2026: 62, 2027: 66 },
  { code: 'trinidad-and-tobago', name: "Trinidad and Tobago", 2026: 78, 2027: 79 },
  { code: 'tunisia', name: "Tunisia", 2026: 69, 2027: 72 },
  { code: 'turkey', name: "Turkey", 2026: 43, 2027: 49 },
  { code: 'istanbul', name: "Istanbul", 2026: 44, 2027: 51 },
  { code: 'turkmenistan', name: "Turkmenistan", 2026: 86, 2027: 91 },
  { code: 'uganda', name: "Uganda", 2026: 51, 2027: 51 },
  { code: 'ukraine', name: "Ukraine", 2026: 62, 2027: 63 },
  { code: 'united-arab-emirates', name: "United Arab Emirates", 2026: 69, 2027: 70 },
  { code: 'united-kingdom', name: "United Kingdom", 2026: 84, 2027: 87 },
  { code: 'london-and-edinburgh', name: "London and Edinburgh", 2026: 89, 2027: 92 },
  { code: 'united-states', name: "United States", 2026: 86, 2027: 89 },
  { code: 'new-york-los-angeles-washington', name: "New York, Los Angeles, Washington", 2026: 93, 2027: 97 },
  { code: 'uruguay', name: "Uruguay", 2026: 56, 2027: 59 },
  { code: 'uzbekistan', name: "Uzbekistan", 2026: 34, 2027: 38 },
  { code: 'vanuatu', name: "Vanuatu", 2026: 69, 2027: 70 },
  { code: 'venezuela', name: "Venezuela", 2026: 107, 2027: 78 },
  { code: 'viet-nam', name: "Viet Nam", 2026: 63, 2027: 67 },
  { code: 'virgin-islands-usa', name: "Virgin Islands (USA)", 2026: 61, 2027: 64 },
  { code: 'yemen', name: "Yemen", 2026: 109, 2027: 129 },
  { code: 'zimbabwe', name: "Zimbabwe", 2026: 122, 2027: 125 },
  { code: 'zambia', name: "Zambia", 2026: 58, 2027: 67 },
];

const COUNTRY_NAMES = new Map(PER_DIEM_COUNTRIES.map((c) => [c.code, c.name]));

export function perDiemCountryName(code: string): string {
  if (code === DOMESTIC_COUNTRY_CODE) return 'Finland (domestic)';
  return COUNTRY_NAMES.get(code) ?? code;
}

export function hasOfficialRates(year: number): year is PerDiemYear {
  return (PER_DIEM_YEARS as readonly number[]).includes(year);
}

/** The year whose amounts apply: the year itself when known, else the nearest known one. */
export function resolveRateYear(year: number): PerDiemYear {
  if (hasOfficialRates(year)) return year;
  return year < PER_DIEM_YEARS[0] ? PER_DIEM_YEARS[0] : PER_DIEM_YEARS[PER_DIEM_YEARS.length - 1];
}

/** Fresh rate snapshot for one calendar year — stored on the trip so later
 * rate changes never retroactively alter it (see `TripRateSnapshot`). */
export function buildRateSnapshot(year: number): TripRateSnapshot {
  const rateYear = resolveRateYear(year);
  return {
    year: rateYear,
    ...BASE_RATES[rateYear],
    countryRates: Object.fromEntries(PER_DIEM_COUNTRIES.map((c) => [c.code, c[rateYear]])),
  };
}

/** Snapshots saved before rates carried a year were all built from the 2026 table. */
export function snapshotYear(rates: Pick<TripRateSnapshot, 'year'>): number {
  return rates.year ?? 2026;
}

const yearOf = (dateTime: string | undefined): number | null =>
  dateTime && /^\d{4}-/.test(dateTime) ? Number(dateTime.slice(0, 4)) : null;

/** The snapshots a trip needs: one per calendar year it touches (two at most in practice). */
export function buildTripRates(
  startDateTime: string,
  endDateTime: string
): { rates: TripRateSnapshot; ratesNextYear?: TripRateSnapshot } {
  const start = yearOf(startDateTime) ?? new Date().getFullYear();
  const end = yearOf(endDateTime) ?? start;
  return {
    rates: buildRateSnapshot(start),
    ...(end > start ? { ratesNextYear: buildRateSnapshot(start + 1) } : {}),
  };
}

export type RateNotice =
  /** No official amounts exist yet for a year of the trip; the nearest year's are used. */
  | { kind: 'not-published'; year: number; usedYear: number }
  /** Official amounts exist, but the trip was saved with another year's. */
  | { kind: 'other-year'; year: number; usedYear: number };

/** What to tell the user about a trip's rates, or null when they match its dates. */
export function rateNotice(
  startDateTime: string,
  endDateTime: string,
  rates: TripRateSnapshot,
  ratesNextYear?: TripRateSnapshot
): RateNotice | null {
  const start = yearOf(startDateTime);
  if (start === null) return null;
  const end = Math.max(start, yearOf(endDateTime) ?? start);
  const used: [number, number][] = [[start, snapshotYear(rates)]];
  if (end > start) used.push([start + 1, snapshotYear(ratesNextYear ?? rates)]);
  for (const [year, usedYear] of used) {
    if (usedYear === year) continue;
    return { kind: hasOfficialRates(year) ? 'other-year' : 'not-published', year, usedYear };
  }
  return null;
}
