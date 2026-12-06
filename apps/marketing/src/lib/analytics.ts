const CONTAINER_ID = /^GTM-[A-Z0-9]{4,12}$/;

export type GtmTag = {
  id: string;
  src: string;
  noscriptSrc: string;
};

// Takes the build-time env value. Returns null (no tag at all) when it is missing or not a GTM container id.
export function gtmTag(value: string | undefined): GtmTag | null {
  const id = (value ?? '').trim();
  if (!CONTAINER_ID.test(id)) {
    return null;
  }
  return {
    id,
    src: `https://www.googletagmanager.com/gtm.js?id=${id}`,
    noscriptSrc: `https://www.googletagmanager.com/ns.html?id=${id}`,
  };
}
