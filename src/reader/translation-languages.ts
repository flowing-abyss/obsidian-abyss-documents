import { getLanguage } from 'obsidian';

export interface TranslationSettings {
  readonly enabled: boolean;
  readonly targetLanguage: string;
}

export const DEFAULT_TRANSLATION: TranslationSettings = { enabled: false, targetLanguage: 'auto' };

export function translationTarget(targetLanguage: string): string {
  if (targetLanguage !== 'auto') return targetLanguage;
  try {
    const locale = new Intl.Locale(getLanguage());
    const { language } = locale;
    if (language === 'zh') return locale.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
    if (language === 'nb' || language === 'nn') return 'no';
    return TRANSLATION_LANGUAGES.includes(language) ? language : 'en';
  } catch {
    return 'en';
  }
}

export const TRANSLATION_LANGUAGES =
  'af am ar as ay az be bg bho bm bn bs ca ceb ckb co cs cy da de doi dv ee el en eo es et eu fa fi fil fr fy ga gd gl gn gom gu ha haw he hi hmn hr ht hu hy id ig ilo is it ja jv ka kk km kn ko kri ku ky la lb lg ln lo lt lv mai mg mi mk ml mn mni mr ms mt my ne nl no ny om or pa pl ps pt qu ro ru rw sa sd si sk sl sm sn so sq sr st su sv sw ta te tg th ti tk tr ts tt ug uk ur uz vi xh yi yo zh-CN zh-TW zu'.split(
    ' ',
  );

// Android WebView ships only a subset of the display names in ICU.
export const LANGUAGE_FALLBACKS: Readonly<Record<string, string>> = {
  as: 'Assamese',
  ay: 'Aymara',
  be: 'Belarusian',
  bho: 'Bhojpuri',
  bm: 'Bambara',
  bs: 'Bosnian',
  ceb: 'Cebuano',
  ckb: 'Central Kurdish',
  co: 'Corsican',
  cy: 'Welsh',
  doi: 'Dogri',
  dv: 'Divehi',
  ee: 'Ewe',
  eo: 'Esperanto',
  fy: 'Western Frisian',
  ga: 'Irish',
  gd: 'Scottish Gaelic',
  gn: 'Guarani',
  gom: 'Konkani',
  ha: 'Hausa',
  haw: 'Hawaiian',
  hmn: 'Hmong',
  ht: 'Haitian Creole',
  ig: 'Igbo',
  ilo: 'Iloko',
  jv: 'Javanese',
  kri: 'Krio',
  ku: 'Kurdish',
  la: 'Latin',
  lb: 'Luxembourgish',
  lg: 'Ganda',
  ln: 'Lingala',
  mai: 'Maithili',
  mg: 'Malagasy',
  mi: 'Māori',
  mni: 'Manipuri',
  mt: 'Maltese',
  ny: 'Nyanja',
  om: 'Oromo',
  or: 'Odia',
  ps: 'Pashto',
  qu: 'Quechua',
  rw: 'Kinyarwanda',
  sa: 'Sanskrit',
  sd: 'Sindhi',
  sm: 'Samoan',
  sn: 'Shona',
  so: 'Somali',
  st: 'Southern Sotho',
  su: 'Sundanese',
  tg: 'Tajik',
  ti: 'Tigrinya',
  tk: 'Turkmen',
  ts: 'Tsonga',
  tt: 'Tatar',
  ug: 'Uyghur',
  xh: 'Xhosa',
  yi: 'Yiddish',
  yo: 'Yoruba',
};
