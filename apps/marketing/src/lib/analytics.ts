const MEASUREMENT_ID = /^G-[A-Za-z0-9]{4,20}$/;

export type AnalyticsTag = {
  id: string;
  src: string;
};

// Takes the build-time env value. Returns null (no tag at all) when it is missing or not a GA4 id.
export function analyticsTag(value: string | undefined): AnalyticsTag | null {
  const id = (value ?? '').trim();
  if (!MEASUREMENT_ID.test(id)) {
    return null;
  }
  return { id, src: `https://www.googletagmanager.com/gtag/js?id=${id}` };
}
