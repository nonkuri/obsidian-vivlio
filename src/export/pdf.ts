import type { BuildContext } from "../build/context";
import { warn } from "../build/context";
import { remoteApi, type RemoteWebContentsInstance } from "../util/electron";
import { AbortError, isAbortError, throwIfAborted, waitUntil } from "../util/async";
import { log } from "../util/log";

/** A table-of-contents entry as the viewer reports it. */
export interface ViewerTocItem {
  id?: string;
  title?: string;
  href?: string;
  children?: ViewerTocItem[];
}

export interface RenderResult {
  pdf: Uint8Array;
  toc: ViewerTocItem[];
  pageCount: number;
  /** Element id -> zero-based page index, read off the laid-out document. */
  anchorPages: Record<string, number>;
  /** What each page is, in order, for `/PageLabels`. */
  pageClasses: PageClass[];
  /** Actual folio counter values, including unprinted blank pages. */
  pageNumbers: number[];
}

export type PageClass = "cover" | "cover-verso" | "back-cover" | "front" | "body";

interface WebviewTag extends HTMLElement {
  src: string;
  nodeintegration: boolean;
  getWebContentsId(): number;
  executeJavaScript(code: string): Promise<unknown>;
  printToPDF(options: Record<string, unknown>): Promise<Uint8Array>;
}

/**
 * Render a built book to PDF.
 *
 * This is the same route vivliostyle-cli takes - wait for the viewer to finish
 * laying out, then print - except that Obsidian already ships the Chromium
 * doing the work, so no browser has to be downloaded (SPEC 2.5, 3.4).
 */
export async function renderPdf(
  context: BuildContext,
  /** The viewer URL, already pointed at the book (see `bookViewerUrl`). */
  viewerUrl: string,
  options: { onProgress?: (message: string) => void } = {},
): Promise<RenderResult> {
  const signal = context.signal;
  throwIfAborted(signal);
  // `createEl` types only HTML tags, and `<webview>` is Electron's, not one
  // of them (see the exception in eslint.config.mjs).
  const webview = document.createElement("webview") as WebviewTag;
  webview.addClass("vivlio-print-webview");
  webview.nodeintegration = false;
  // Belt and braces with the CSS: this reaches the guest even when
  // `electron.remote` is unavailable, and it is set before the first load,
  // which is the only time web preferences are read.
  webview.setAttribute("webpreferences", "backgroundThrottling=false");
  let debuggerHandle: RemoteWebContentsInstance | null = null;
  const abortListener = () => {
    webview.remove();
  };
  signal?.addEventListener("abort", abortListener, { once: true });

  // Subframes can fail before the viewer's first dom-ready.
  const failures: string[] = [];
  const recordFailure = (event: LoadFailureEvent) => {
    const message = loadFailure(event);
    if (message) failures.push(message);
  };
  webview.addEventListener("did-fail-load", recordFailure);

  try {
    options.onProgress?.("loading");
    debuggerHandle = await emulatePrintMedia(context, webview);
    await loadPage(webview, viewerUrl, context);
    log.debug("viewer loaded");

    options.onProgress?.("typesetting");
    await waitForViewer(webview, context.settings.printTimeoutMs, signal, failures);

    options.onProgress?.("images");
    await waitForImages(webview, context);
    throwIfAborted(signal);

    const toc = (await webview
      .executeJavaScript("JSON.parse(JSON.stringify(window.coreViewer.getTOC() || []))")
      .catch(() => [])) as ViewerTocItem[];
    const layout = await readLayout(webview, context);

    throwIfAborted(signal);
    options.onProgress?.("printing");
    // `margins` takes inches, and the key is `margins` - the older
    // `margin: { marginType }` form is silently ignored, which leaves the
    // default one-centimetre margin around a page the theme already sized.
    const pdf = await webview.printToPDF({
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      printBackground: true,
      preferCSSPageSize: true,
      generateTaggedPDF: context.settings.taggedPdf,
      generateDocumentOutline: false,
    });
    throwIfAborted(signal);
    log.debug(`printed ${pdf.byteLength} bytes`);

    return {
      pdf,
      toc,
      pageCount: layout.pageClasses.length,
      anchorPages: layout.anchorPages,
      pageClasses: layout.pageClasses,
      pageNumbers: layout.pageNumbers,
    };
  } catch (error) {
    // Removing the guest on abort can reject an in-flight Electron call
    // with an ordinary "guest destroyed" error, including during image checks.
    throwIfAborted(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", abortListener);
    webview.removeEventListener("did-fail-load", recordFailure);
    detach(debuggerHandle);
    webview.remove();
  }
}

interface LayoutInfo {
  anchorPages: Record<string, number>;
  pageClasses: PageClass[];
  pageNumbers: number[];
}

/**
 * Read where things ended up on paper.
 *
 * Vivliostyle renders each page into its own `[data-vivliostyle-page-container]`,
 * so walking those containers gives both the page an anchor landed on (for
 * bookmarks) and what kind of page it is (for page labels) - neither of which
 * can be known before the book is laid out.
 */
async function readLayout(webview: WebviewTag, context: BuildContext): Promise<LayoutInfo> {
  const kinds = context.chapters.map((chapter): PageClass =>
    chapter.isBackCover ? "back-cover" : chapter.role === "doc-cover" ? "cover" : chapter.isFrontMatter ? "front" : "body",
  );
  const result = await webview
    .executeJavaScript(
      `(() => {
         const pages = Array.from(
           document.querySelectorAll('[data-vivliostyle-page-container]')
         );
         const anchorPages = {};
         const kinds = ${JSON.stringify(kinds)};
         // A CSS reset on the document root also reaches an empty page that
         // \`break-before: left/right\` inserts before its content. It is not a
         // second body page: retain the preceding sequence for the blank, and
         // start the new sequence on the following content page.
         const pageNumbers = pages.map(page => page.vivlioPageNumber);
         const preResetBlanks = pages.map((page, index) =>
           kinds[Number(page.getAttribute('data-vivliostyle-spine-index'))] !== 'back-cover' &&
           index + 1 < pages.length &&
           pageNumbers[index] === pageNumbers[index + 1] &&
           page.getAttribute('data-vivliostyle-spine-index') ===
             pages[index + 1].getAttribute('data-vivliostyle-spine-index') &&
           !page.textContent.trim()
         );
         const coverVersos = pages.map((page, index) =>
           index > 0 && page.vivlioIsCoverVerso === true
         );
         for (let index = 0; index < pages.length; index += 1) {
           if (preResetBlanks[index]) {
             pageNumbers[index] = index > 0 ? pageNumbers[index - 1] + 1 : pageNumbers[index] - 1;
           }
         }
         const pageClasses = pages.map((page, index) => {
           for (const element of page.querySelectorAll('[id]')) {
             if (anchorPages[element.id] === undefined) {
               anchorPages[element.id] = pages.indexOf(page);
             }
           }
           const spine = Number(page.getAttribute('data-vivliostyle-spine-index'));
           if (coverVersos[index]) return 'cover-verso';
           if (preResetBlanks[index] && spine > 0) return kinds[spine - 1] || 'front';
           return kinds[spine] || 'body';
         });
         // Supplied by the bundled viewer patch, from the final counter state.
         // A blank page has no manuscript element to classify or read from.
         return { anchorPages, pageClasses, pageNumbers };
       })()`,
    )
    .catch(() => null);

  const info = result as LayoutInfo | null;
  return {
    anchorPages: info?.anchorPages ?? {},
    pageClasses: info?.pageClasses ?? [],
    pageNumbers: info?.pageNumbers ?? [],
  };
}

/**
 * Switch the webview to print media over the Chrome DevTools Protocol.
 *
 * Without this the theme's `@media screen` rules take part in the layout and
 * the PDF differs from the printed design. If the debugger cannot be attached
 * the export still runs, with a warning, rather than failing outright.
 */
async function emulatePrintMedia(
  context: BuildContext,
  webview: WebviewTag,
): Promise<RemoteWebContentsInstance | null> {
  const webContents = remoteApi("webContents");
  if (!webContents) {
    warnScreenStyles(context);
    return null;
  }

  // A fresh guest may never emit dom-ready for about:blank. Load a real
  // local document so we can set print media before Vivliostyle starts
  // evaluating media queries (SPEC 3.5).
  context.workspace.putText("print.html", "<!doctype html><title>Vivlio</title>");
  await loadPage(webview, `${context.workspaceBase}print.html`, context);
  throwIfAborted(context.signal);

  let attached: RemoteWebContentsInstance | null = null;
  try {
    const target = webContents.fromId(webview.getWebContentsId());
    if (!target) throw new Error("print webview unavailable");

    // Vivliostyle lays out across `setTimeout` callbacks, and Chromium clamps
    // timers to about one a second in a page it considers hidden - which a
    // webview parked off-screen is. Left throttled, a book of any size never
    // finishes composing.
    target.setBackgroundThrottling?.(false);

    if (!target.debugger.isAttached()) {
      target.debugger.attach("1.3");
      attached = target;
    }
    await target.debugger.sendCommand("Emulation.setEmulatedMedia", { media: "print" });
    return attached;
  } catch (error) {
    detach(attached);
    throwIfAborted(context.signal);
    log.error("could not emulate print media", error);
    warnScreenStyles(context);
    return null;
  }
}

function warnScreenStyles(context: BuildContext): void {
  warn(context, {
    kind: "unsupported",
    message: "could not switch to print media; screen styles may leak into the PDF",
  });
}

function detach(handle: RemoteWebContentsInstance | null): void {
  try {
    if (handle?.debugger.isAttached()) handle.debugger.detach();
  } catch (error) {
    log.debug("debugger detach failed", error);
  }
}

/**
 * Wait for `window.coreViewer.readyState === "complete"` (SPEC 2.5).
 *
 * Reports the last state it saw, so a timeout says whether the viewer never
 * loaded at all or simply had not finished composing.
 */
async function waitForViewer(
  webview: WebviewTag,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  failures: string[],
): Promise<void> {
  let last: unknown = "(no viewer)";
  try {
    await waitUntil(
      async () => {
        last = await webview
          .executeJavaScript("(window.coreViewer && window.coreViewer.readyState) || null")
          .catch((error: unknown) => `(unreadable: ${String(error)})`);
        log.debug(`viewer readyState: ${String(last)}`);
        return last === "complete";
      },
      { timeoutMs, intervalMs: 250, signal, label: "the typesetter" },
    );
  } catch (error) {
    if (isAbortError(error)) throw error;
    const reason = failures.length > 0 ? `; page errors: ${failures.join(", ")}` : "";
    throw new Error(
      `the typesetter did not finish (last state: ${String(last)})${reason}`,
    );
  }
}

/** Wait for all page images to load, excluding the viewer's own controls. */
async function waitForImages(webview: WebviewTag, context: BuildContext): Promise<void> {
  // In an off-screen guest, decode() can wait indefinitely for a paint even
  // for fully loaded PNGs. Limit only this extra decode step (SPEC 5.8(5)).
  const check = `(async () => {
    const images = Array.from(document.querySelectorAll('[data-vivliostyle-page-container] img'));
    for (const image of images) {
      if (!image.complete && image.loading === 'lazy') image.loading = 'eager';
    }
    if (!images.every(image => image.complete)) return false;
    if (images.length) {
      await Promise.race([
        Promise.all(images.map(image => image.decode().catch(() => {}))),
        new Promise(resolve => setTimeout(resolve, 250))
      ]);
    }
    return true;
  })()`;
  await waitUntil(
    async () => (await webview.executeJavaScript(check)) === true,
    { timeoutMs: context.settings.printTimeoutMs, signal: context.signal, label: "page images" },
  );
}

interface LoadFailureEvent extends Event {
  isMainFrame?: boolean;
  errorCode?: number;
  errorDescription?: string;
}

function loadFailure(event: LoadFailureEvent): string | null {
  // -3 is ABORTED, which a normal in-page navigation also reports.
  if (event.errorCode === -3) return null;
  return `${event.errorDescription ?? "load failed"} (${event.errorCode})`;
}

function loadPage(webview: WebviewTag, url: string, context: BuildContext): Promise<void> {
  const { signal } = context;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      webview.removeEventListener("dom-ready", onReady);
      webview.removeEventListener("did-fail-load", onFailure);
      signal?.removeEventListener("abort", onAbort);
      window.clearTimeout(timer);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onFailure = (event: LoadFailureEvent) => {
      const message = loadFailure(event);
      if (!message || event.isMainFrame === false) return;
      cleanup();
      reject(new Error(message));
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortError());
    };
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for dom-ready"));
    }, context.settings.printTimeoutMs);

    // The initial attachment and later src changes can both start a load.
    webview.addEventListener("dom-ready", onReady);
    webview.addEventListener("did-fail-load", onFailure);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      webview.src = url;
      if (!webview.isConnected) document.body.appendChild(webview);
    } catch (error) {
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
