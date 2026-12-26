/**
 * Local server test.
 *
 * The preview serves the vault over loopback, so the defences of SPEC 5.12
 * are behaviour worth pinning down: token, Host check, method allowlist,
 * path containment, and no CORS headers.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PreviewServer } from "../src/server/static";
import { Workspace } from "../src/build/workspace";
import { CFI_PARAM, EPAGE_PARAM, POSITION_MESSAGE } from "../src/server/keepPage";

interface Result {
  status: number;
  body: string;
  headers: Record<string, string>;
}

async function get(
  url: string,
  options: { method?: string; host?: string } = {},
): Promise<Result> {
  const parsed = new URL(url);
  const http = await import("http");
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method ?? "GET",
        headers: options.host ? { Host: options.host } : undefined,
      },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body,
            headers: response.headers as Record<string, string>,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}

const checks: { label: string; ok: boolean; detail?: string }[] = [];
function check(label: string, ok: boolean, detail?: string): void {
  checks.push({ label, ok, detail });
}

/** Model /tmp -> /private/tmp where directory links are supported. */
function linkDirectories(vault: string, outside: string): boolean {
  const type = process.platform === "win32" ? "junction" : "dir";
  try {
    fs.symlinkSync(vault, `${vault}-link`, type);
    fs.symlinkSync(outside, `${outside}-link`, type);
    fs.symlinkSync(outside, path.join(vault, "escape"), type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(code)) throw error;
    process.stdout.write(`SKIP directory link checks (${code})\n`);
    return false;
  }
}

async function checkServer(server: PreviewServer, root: string): Promise<string> {
  const vault = path.join(root, "vault");
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(vault, "note.md"), "hello vault");
  fs.mkdirSync(path.join(vault, "sub"));
  fs.writeFileSync(path.join(vault, "sub", "fig.txt"), "figure");

  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "should never be served");

  const linked = linkDirectories(vault, outside);
  const outsideRoot = linked ? `${outside}-link` : outside;
  await server.start({ vaultRoot: linked ? `${vault}-link` : vault });

  const workspace = new Workspace("book");
  workspace.putText("index.html", "<p>generated</p>");
  server.addWorkspace(workspace);

  const base = server.base;
  const port = new URL(base).port;

  const generated = await get(`${base}/w/book/index.html`);
  check("serves a generated document", generated.body === "<p>generated</p>", generated.body);
  check(
    "no CORS header",
    generated.headers["access-control-allow-origin"] === undefined,
    JSON.stringify(generated.headers),
  );

  const vaultFile = await get(`${base}/vault/sub/fig.txt`);
  check("serves a vault file", vaultFile.body === "figure", vaultFile.body);
  if (linked) {
    const linkedEscape = await get(`${base}/vault/escape/secret.txt`);
    check("refuses a link out of the vault", linkedEscape.status === 404);
  }

  const badToken = await get(
    `http://127.0.0.1:${port}/s/${"0".repeat(32)}/vault/note.md`,
  );
  check("wrong token is 404, not 403", badToken.status === 404, String(badToken.status));

  const badHost = await get(`${base}/vault/note.md`, { host: "book.example.com" });
  check("foreign Host is rejected", badHost.status === 404, String(badHost.status));

  const post = await get(`${base}/vault/note.md`, { method: "POST" });
  check("POST is 405", post.status === 405, String(post.status));

  const escape = await get(`${base}/vault/../../etc/passwd`);
  check("path traversal is refused", escape.status === 404, String(escape.status));

  const encodedEscape = await get(
    `http://127.0.0.1:${port}/s/${base.split("/").pop()}/vault/%2e%2e%2f%2e%2e%2fsecret.txt`,
  );
  check("encoded traversal is refused", encodedEscape.status === 404, String(encodedEscape.status));

  // An asset registered as an absolute path outside the vault is only served
  // when its directory was explicitly allowed.
  workspace.addAsset({
    publicPath: "assets/secret.txt",
    kind: "absolute",
    absolutePath: path.join(outsideRoot, "secret.txt"),
    mime: "text/plain",
    label: "secret",
  });
  const denied = await get(`${base}/w/book/assets/secret.txt`);
  check("unlisted outside root is refused", denied.status === 404, String(denied.status));

  workspace.extraRoots.add(path.join(root, "missing"));
  workspace.extraRoots.add(outsideRoot);
  const allowed = await get(`${base}/w/book/assets/secret.txt`);
  check(
    "explicitly allowed root is served",
    allowed.body === "should never be served",
    `${allowed.status} ${allowed.body}`,
  );
  if (linked) {
    check("workspace roots do not extend the vault", (await get(`${base}/vault/escape/secret.txt`)).status === 404);
  }
  workspace.addAsset({
    publicPath: "assets/escape.txt",
    kind: "vault",
    vaultPath: linked ? "escape/secret.txt" : "../outside/secret.txt",
    mime: "text/plain",
    label: "escape",
  });
  const escapedAsset = await get(`${base}/w/book/assets/escape.txt`);
  check("a vault asset cannot escape into a font root", escapedAsset.status === 404);

  // The viewer resolves `src` as written: a percent-encoded URL becomes a
  // relative path under the viewer's own directory, 404s, and leaves the
  // viewer waiting for a document that never arrives.
  const bookUrl = server.bookViewerUrl(`${base}/w/book/publication.json`, {
    renderAllPages: true,
  });
  check(
    "viewer url keeps src unencoded",
    bookUrl.includes(`#src=${base}/w/book/publication.json&`),
    bookUrl,
  );
  check("viewer url asks for a book", bookUrl.includes("bookMode=true"), bookUrl);
  // Vivliostyle runs the scripts it finds in a publication unless it is told
  // not to, and its default is to allow them. The documents served here are
  // typeset from the vault, and nothing in a book needs to run.
  check(
    "viewer url turns scripting off",
    bookUrl.includes("allowScripts=false"),
    bookUrl,
  );

  // A rebuild replaces the frame's src, so the page the reader had reached
  // travels back in the fragment and is applied by the served script.
  check(
    "the viewer url carries no page when there is none to return to",
    !server
      .bookViewerUrl(`${base}/w/book/publication.json`, { renderAllPages: true, epage: 0 })
      .includes(EPAGE_PARAM),
  );
  const resumed = server.bookViewerUrl(`${base}/w/book/publication.json`, {
    renderAllPages: true,
    epage: 7,
  });
  check("the viewer url carries the page to return to", resumed.includes(`${EPAGE_PARAM}=7`), resumed);

  const cfi = "epubcfi(/8!/4/2[vivlio-start]/10/6)";
  const resumedAtSource = server.bookViewerUrl(`${base}/w/book/publication.json`, {
    renderAllPages: false,
    cfi,
    epage: 7,
  });
  check(
    "a source position takes precedence over an approximate page",
    resumedAtSource.includes(`${CFI_PARAM}=${cfi}`) && !resumedAtSource.includes(EPAGE_PARAM),
    resumedAtSource,
  );
  const escapedCfi = server.bookViewerUrl(`${base}/w/book/publication.json`, {
    renderAllPages: false,
    cfi: "epubcfi(/8!/4/2[id with + & #]/2)",
  });
  check(
    "unsafe CFI characters cannot split viewer parameters",
    escapedCfi.includes("id%20with%20%2B%20%26%20%23"),
    escapedCfi,
  );

  // What the frame's messages have to be checked against. `base` carries the
  // session path too, and a MessageEvent's origin never does, so comparing
  // against it silently discards every message the frame sends.
  check(
    "the origin is an origin",
    /^http:\/\/127\.0\.0\.1:\d+$/.test(server.origin),
    server.origin,
  );
  check("and the base is not", server.base !== server.origin && server.base.startsWith(server.origin));

  // The script rides with the viewer the plugin serves; the app itself is on
  // another origin and cannot reach into the frame to ask.
  const viewerPage = await get(`${base}/viewer/index.html`);
  check(
    "the served viewer carries the script that keeps the page",
    viewerPage.body.includes(POSITION_MESSAGE) &&
      viewerPage.body.includes("payload.cfi") &&
      viewerPage.body.includes("navigateToPage"),
    String(viewerPage.status),
  );
  check(
    "the script is inside the document it was put in",
    viewerPage.body.lastIndexOf(POSITION_MESSAGE) < viewerPage.body.lastIndexOf("</body>"),
  );

  return base;
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vivlio-server-"));
  const server = new PreviewServer();
  let base: string;
  try {
    base = await checkServer(server, root);
  } finally {
    try {
      await server.stop();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  const afterStop = await get(`${base}/w/book/index.html`).catch(() => null);
  check("nothing is listening after stop", afterStop === null);

  let failed = 0;
  for (const result of checks) {
    if (!result.ok) failed += 1;
    process.stdout.write(
      `${result.ok ? "ok  " : "FAIL"} ${result.label}${
        result.detail && !result.ok ? `\n     ${result.detail}` : ""
      }\n`,
    );
  }
  if (failed > 0) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  process.stdout.write("\nall checks passed\n");
}

void main();
