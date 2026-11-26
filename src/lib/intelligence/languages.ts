/**
 * Canonical 114-language catalogue. Pure data, no provider calls.
 *
 * These are 114 distinct languages, not 114 regional locale variants. Script,
 * RTL and transliteration metadata are guidance for the reasoning model; they
 * are not evidence of equal quality across languages.
 */
export interface SupportedLanguage {
  code: string;
  name: string;
  script: string;
  rtl: boolean;
  transliteration: boolean;
}

export const LANGUAGE_CATALOGUE_VERSION = 1;

export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = [
  { code: "af", name: "Afrikaans", script: "Latn", rtl: false, transliteration: false },
  { code: "am", name: "Amharic", script: "Ethi", rtl: false, transliteration: false },
  { code: "ar", name: "Arabic", script: "Arab", rtl: true, transliteration: true },
  { code: "az", name: "Azerbaijani", script: "Latn", rtl: false, transliteration: false },
  { code: "be", name: "Belarusian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "bn", name: "Bengali", script: "Beng", rtl: false, transliteration: true },
  { code: "bs", name: "Bosnian", script: "Latn", rtl: false, transliteration: false },
  { code: "bg", name: "Bulgarian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "my", name: "Burmese", script: "Mymr", rtl: false, transliteration: false },
  { code: "ca", name: "Catalan", script: "Latn", rtl: false, transliteration: false },
  { code: "zh", name: "Chinese", script: "Hans", rtl: false, transliteration: true },
  { code: "hr", name: "Croatian", script: "Latn", rtl: false, transliteration: false },
  { code: "cs", name: "Czech", script: "Latn", rtl: false, transliteration: false },
  { code: "da", name: "Danish", script: "Latn", rtl: false, transliteration: false },
  { code: "nl", name: "Dutch", script: "Latn", rtl: false, transliteration: false },
  { code: "en", name: "English", script: "Latn", rtl: false, transliteration: false },
  { code: "eo", name: "Esperanto", script: "Latn", rtl: false, transliteration: false },
  { code: "et", name: "Estonian", script: "Latn", rtl: false, transliteration: false },
  { code: "fi", name: "Finnish", script: "Latn", rtl: false, transliteration: false },
  { code: "fr", name: "French", script: "Latn", rtl: false, transliteration: false },
  { code: "gl", name: "Galician", script: "Latn", rtl: false, transliteration: false },
  { code: "ka", name: "Georgian", script: "Geor", rtl: false, transliteration: false },
  { code: "de", name: "German", script: "Latn", rtl: false, transliteration: false },
  { code: "el", name: "Greek", script: "Grek", rtl: false, transliteration: true },
  { code: "gu", name: "Gujarati", script: "Gujr", rtl: false, transliteration: true },
  { code: "ha", name: "Hausa", script: "Latn", rtl: false, transliteration: false },
  { code: "he", name: "Hebrew", script: "Hebr", rtl: true, transliteration: true },
  { code: "hi", name: "Hindi", script: "Deva", rtl: false, transliteration: true },
  { code: "hu", name: "Hungarian", script: "Latn", rtl: false, transliteration: false },
  { code: "is", name: "Icelandic", script: "Latn", rtl: false, transliteration: false },
  { code: "ig", name: "Igbo", script: "Latn", rtl: false, transliteration: false },
  { code: "id", name: "Indonesian", script: "Latn", rtl: false, transliteration: false },
  { code: "ga", name: "Irish", script: "Latn", rtl: false, transliteration: false },
  { code: "it", name: "Italian", script: "Latn", rtl: false, transliteration: false },
  { code: "ja", name: "Japanese", script: "Jpan", rtl: false, transliteration: true },
  { code: "kn", name: "Kannada", script: "Knda", rtl: false, transliteration: true },
  { code: "kk", name: "Kazakh", script: "Cyrl", rtl: false, transliteration: false },
  { code: "km", name: "Khmer", script: "Khmr", rtl: false, transliteration: false },
  { code: "rw", name: "Kinyarwanda", script: "Latn", rtl: false, transliteration: false },
  { code: "ko", name: "Korean", script: "Hang", rtl: false, transliteration: true },
  { code: "ku", name: "Kurdish", script: "Arab", rtl: true, transliteration: false },
  { code: "ky", name: "Kyrgyz", script: "Cyrl", rtl: false, transliteration: false },
  { code: "lo", name: "Lao", script: "Laoo", rtl: false, transliteration: false },
  { code: "la", name: "Latin", script: "Latn", rtl: false, transliteration: false },
  { code: "lv", name: "Latvian", script: "Latn", rtl: false, transliteration: false },
  { code: "lt", name: "Lithuanian", script: "Latn", rtl: false, transliteration: false },
  { code: "mk", name: "Macedonian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "mg", name: "Malagasy", script: "Latn", rtl: false, transliteration: false },
  { code: "ms", name: "Malay", script: "Latn", rtl: false, transliteration: false },
  { code: "ml", name: "Malayalam", script: "Mlym", rtl: false, transliteration: true },
  { code: "mt", name: "Maltese", script: "Latn", rtl: false, transliteration: false },
  { code: "mi", name: "Maori", script: "Latn", rtl: false, transliteration: false },
  { code: "mr", name: "Marathi", script: "Deva", rtl: false, transliteration: true },
  { code: "mn", name: "Mongolian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "ne", name: "Nepali", script: "Deva", rtl: false, transliteration: true },
  { code: "no", name: "Norwegian", script: "Latn", rtl: false, transliteration: false },
  { code: "ny", name: "Chichewa", script: "Latn", rtl: false, transliteration: false },
  { code: "fa", name: "Persian", script: "Arab", rtl: true, transliteration: true },
  { code: "pl", name: "Polish", script: "Latn", rtl: false, transliteration: false },
  { code: "pt", name: "Portuguese", script: "Latn", rtl: false, transliteration: false },
  { code: "pa", name: "Punjabi", script: "Guru", rtl: false, transliteration: true },
  { code: "qu", name: "Quechua", script: "Latn", rtl: false, transliteration: false },
  { code: "ro", name: "Romanian", script: "Latn", rtl: false, transliteration: false },
  { code: "ru", name: "Russian", script: "Cyrl", rtl: false, transliteration: true },
  { code: "sm", name: "Samoan", script: "Latn", rtl: false, transliteration: false },
  { code: "sa", name: "Sanskrit", script: "Deva", rtl: false, transliteration: false },
  { code: "gd", name: "Scottish Gaelic", script: "Latn", rtl: false, transliteration: false },
  { code: "sr", name: "Serbian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "sn", name: "Shona", script: "Latn", rtl: false, transliteration: false },
  { code: "sd", name: "Sindhi", script: "Arab", rtl: true, transliteration: false },
  { code: "si", name: "Sinhala", script: "Sinh", rtl: false, transliteration: false },
  { code: "sk", name: "Slovak", script: "Latn", rtl: false, transliteration: false },
  { code: "sl", name: "Slovenian", script: "Latn", rtl: false, transliteration: false },
  { code: "so", name: "Somali", script: "Latn", rtl: false, transliteration: false },
  { code: "es", name: "Spanish", script: "Latn", rtl: false, transliteration: false },
  { code: "su", name: "Sundanese", script: "Latn", rtl: false, transliteration: false },
  { code: "sw", name: "Swahili", script: "Latn", rtl: false, transliteration: false },
  { code: "sv", name: "Swedish", script: "Latn", rtl: false, transliteration: false },
  { code: "tl", name: "Tagalog", script: "Latn", rtl: false, transliteration: false },
  { code: "tg", name: "Tajik", script: "Cyrl", rtl: false, transliteration: false },
  { code: "ta", name: "Tamil", script: "Taml", rtl: false, transliteration: true },
  { code: "tt", name: "Tatar", script: "Cyrl", rtl: false, transliteration: false },
  { code: "te", name: "Telugu", script: "Telu", rtl: false, transliteration: true },
  { code: "th", name: "Thai", script: "Thai", rtl: false, transliteration: true },
  { code: "bo", name: "Tibetan", script: "Tibt", rtl: false, transliteration: false },
  { code: "tr", name: "Turkish", script: "Latn", rtl: false, transliteration: false },
  { code: "tk", name: "Turkmen", script: "Latn", rtl: false, transliteration: false },
  { code: "ug", name: "Uyghur", script: "Arab", rtl: true, transliteration: false },
  { code: "uk", name: "Ukrainian", script: "Cyrl", rtl: false, transliteration: false },
  { code: "ur", name: "Urdu", script: "Arab", rtl: true, transliteration: true },
  { code: "uz", name: "Uzbek", script: "Latn", rtl: false, transliteration: false },
  { code: "vi", name: "Vietnamese", script: "Latn", rtl: false, transliteration: false },
  { code: "cy", name: "Welsh", script: "Latn", rtl: false, transliteration: false },
  { code: "xh", name: "Xhosa", script: "Latn", rtl: false, transliteration: false },
  { code: "yi", name: "Yiddish", script: "Hebr", rtl: true, transliteration: true },
  { code: "yo", name: "Yoruba", script: "Latn", rtl: false, transliteration: false },
  { code: "zu", name: "Zulu", script: "Latn", rtl: false, transliteration: false },
  { code: "eu", name: "Basque", script: "Latn", rtl: false, transliteration: false },
  { code: "hy", name: "Armenian", script: "Armn", rtl: false, transliteration: false },
  { code: "fo", name: "Faroese", script: "Latn", rtl: false, transliteration: false },
  { code: "fj", name: "Fijian", script: "Latn", rtl: false, transliteration: false },
  { code: "fy", name: "Frisian", script: "Latn", rtl: false, transliteration: false },
  { code: "hz", name: "Herero", script: "Latn", rtl: false, transliteration: false },
  { code: "ho", name: "Hiri Motu", script: "Latn", rtl: false, transliteration: false },
  { code: "ia", name: "Interlingua", script: "Latn", rtl: false, transliteration: false },
  { code: "ie", name: "Interlingue", script: "Latn", rtl: false, transliteration: false },
  { code: "iu", name: "Inuktitut", script: "Cani", rtl: false, transliteration: false },
  { code: "ik", name: "Inupiaq", script: "Latn", rtl: false, transliteration: false },
  { code: "jv", name: "Javanese", script: "Latn", rtl: false, transliteration: false },
  { code: "kl", name: "Kalaallisut", script: "Latn", rtl: false, transliteration: false },
  { code: "kr", name: "Kanuri", script: "Latn", rtl: false, transliteration: false },
  { code: "ks", name: "Kashmiri", script: "Arab", rtl: true, transliteration: false },
  { code: "kv", name: "Komi", script: "Latn", rtl: false, transliteration: false },
  { code: "kg", name: "Kongo", script: "Latn", rtl: false, transliteration: false },
] as const;

export const LANGUAGE_CODES: readonly string[] = SUPPORTED_LANGUAGES.map((language) => language.code);

const LANGUAGE_BY_CODE = new Map(SUPPORTED_LANGUAGES.map((language) => [language.code, language]));

export function isSupportedLanguage(code: string): boolean {
  return LANGUAGE_BY_CODE.has(code.toLowerCase());
}

export function languageInfo(code: string): SupportedLanguage | null {
  return LANGUAGE_BY_CODE.get(code.toLowerCase()) ?? null;
}

/** Locale hints are advisory only; the model decides from the user's own words. */
export const LOCALE_LANGUAGE_HINTS: Readonly<Record<string, string>> = {
  en: "en", es: "es", hi: "hi", ar: "ar", bn: "bn", de: "de", fr: "fr", ja: "ja",
  ko: "ko", pt: "pt", ru: "ru", zh: "zh", nl: "nl", it: "it", tr: "tr", pl: "pl",
  uk: "uk", vi: "vi", th: "th", ta: "ta", te: "te", mr: "mr", ur: "ur", fa: "fa",
};
