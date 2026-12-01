// A garden someone published, drawn from the file in their own repository. The page asks
// GitHub for that one file and nothing else; there is no account and no server of ours.

import { CALENDAR_SCALE, composeCalendar } from "../calendar";
import { SpanartError } from "../errors";
import { MAX_PROFILE_CHARS, decodeProfile } from "../profile";
import { encodePng } from "../render/png";
import { count, el, report, setStatus } from "./dom";
import { showGarden } from "./gallery";

const FETCH_TIMEOUT_MS = 15_000;
/** GitHub's own limits: a login of up to 39 characters, a repository name of up to 100. */
const USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/;
/** A garden file served next to the page: a relative path, never another site. */
const LOCAL_FILE = /^\.\/[A-Za-z0-9._-]{1,80}\.json$/;

interface Source {
  url: string;
  /** Whose garden it is, for the heading. */
  owner: string;
}

/** Where `?u=name`, `?u=name/repository` or `?garden=./file.json` points; null when the page was not asked for a profile. */
function sourceOf(params: URLSearchParams): Source | null {
  const local = params.get("garden");
  if (local !== null) {
    if (!LOCAL_FILE.test(local)) throw new SpanartError("INVALID_PROFILE", "a garden file given to the page is a .json file next to it");
    return { url: local, owner: "A published" };
  }
  const asked = params.get("u");
  if (asked === null) return null;
  // A profile lives in the repository named after its owner, unless another one is named.
  const [user, repository = user, ...rest] = asked.split("/");
  if (user === undefined || rest.length > 0 || !USER.test(user) || !REPOSITORY.test(repository!) || repository === "." || repository === "..") {
    throw new SpanartError("INVALID_PROFILE", "a profile is a GitHub name, or name/repository");
  }
  return { url: `https://raw.githubusercontent.com/${user}/${repository}/HEAD/spanart/garden.json`, owner: `${user}'s` };
}

async function load(source: Source): Promise<void> {
  setStatus("status", "Fetching the garden…");
  let response: Response;
  try {
    response = await fetch(source.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    // A network failure or a timeout: an operating condition, said plainly.
    if (!(error instanceof TypeError) && (error as Error).name !== "TimeoutError") throw error;
    throw new SpanartError("INVALID_PROFILE", "the garden file could not be fetched");
  }
  if (response.status === 404) throw new SpanartError("INVALID_PROFILE", "no garden is published there (spanart/garden.json was not found)");
  if (!response.ok) throw new SpanartError("INVALID_PROFILE", `the garden file could not be fetched (${response.status})`);
  // Bounded before it is parsed: a file far larger than any garden is not read to the end.
  const text = await response.text();
  if (text.length > MAX_PROFILE_CHARS) throw new SpanartError("INVALID_PROFILE", "that file is far larger than a garden");
  const profile = decodeProfile(text);

  const calendar = composeCalendar(profile.days, { season: profile.season, endDay: profile.endDay });
  const image = el<HTMLImageElement>("profileCalendar");
  image.src = URL.createObjectURL(new Blob([new Uint8Array(encodePng(calendar.image, CALENDAR_SCALE))], { type: "image/png" }));
  image.alt = `A year of agent work as a grid of days: ${calendar.activeDays} days with runs`;
  el("profileHeading").textContent = `${source.owner} year of agent work`;
  el("profileSection").hidden = false;
  showGarden({ season: profile.season, pieces: profile.plants });
  el("galleryHeading").textContent = "A few of its plants";
  setStatus("status", "");
  el("profileSection").scrollIntoView({ block: "start" });
  count("link_opened");
}

/** Draw the profile the address asks for, if it asks for one. Answers whether it did. */
export function openProfile(): boolean {
  let source: Source | null;
  try {
    source = sourceOf(new URLSearchParams(location.search));
  } catch (error) {
    report("status", error);
    return true;
  }
  if (source === null) return false;
  void load(source).catch((error: unknown) => report("status", error));
  return true;
}
