import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import type { BuildContext } from "../src/build/context";
import { Workspace } from "../src/build/workspace";
import { renderPdf } from "../src/export/pdf";
import { remote, remoteApi } from "../src/util/electron";
import { logHistory } from "../src/util/log";

const workspaceBase = "http://127.0.0.1:1234/w/book/";
const viewerUrl = "http://127.0.0.1:1234/viewer/index.html#src=" + workspaceBase + "publication.json";

function fixture() {
  const controller = new AbortController();
  const context = {
    signal: controller.signal, settings: { printTimeoutMs: 1000 },
    workspace: new Workspace("book"), workspaceBase, warnings: [], chapters: [],
  } as unknown as BuildContext;
  const events: string[] = [];
  const modules = new Map<string, unknown>([["electron", {}]]);
  const target = {
    debugger: {
      isAttached: () => events.includes("attach"),
      attach: () => events.push("attach"),
      detach: () => events.push("detach"),
      sendCommand: async (_method: string, options: { media: string }) => {
        await Promise.resolve();
        events.push(options.media);
      },
    },
  };
  const bridge = { webContents: { fromId: () => target } };
  class Guest extends EventTarget {
    isConnected = false;
    private url = "";
    addClass() {}
    setAttribute() {}
    getWebContentsId() { return 1; }
    set src(url: string) {
      this.url = url;
      if (this.isConnected) this.navigate();
    }
    navigate() {
      // Simulate a guest that never reports a DOM for its initial blank page.
      if (this.url === "about:blank") return;
      if (this.url === viewerUrl) events.push("viewer");
      else {
        assert.ok(this.url.startsWith(workspaceBase));
        assert.ok(context.workspace.getFile(this.url.slice(workspaceBase.length)));
        events.push("bootstrap");
      }
      // A fast local page can be ready as soon as the guest is attached.
      this.dispatchEvent(new Event("dom-ready"));
    }
    async executeJavaScript(code: string) {
      if (code.includes("readyState")) return "complete";
      if (code.includes("getTOC")) return [];
      if (code.includes("pageClasses")) return null;
      const image = { complete: true, decode: () => new Promise(() => {}) };
      return vm.runInNewContext(code, {
        document: { images: [image], querySelectorAll: () => [image] }, setTimeout, clearTimeout,
      }) as unknown;
    }
    async printToPDF() { events.push("pdf"); return new Uint8Array([1]); }
    remove() { this.isConnected = false; }
  }
  const guest = new Guest();
  Object.assign(globalThis, {
    window: { setTimeout, clearTimeout, require(name: string) {
      if (!modules.has(name)) throw new Error("module unavailable");
      return modules.get(name);
    } },
    document: { createElement: () => guest, body: { appendChild() {
      guest.isConnected = true;
      guest.navigate();
    } } },
  });
  return { context, guest, controller, events, modules, bridge };
}

void test("PDF export without remote opens the viewer directly", async () => {
  const plain = fixture();
  assert.equal(remote(), null);
  await renderPdf(plain.context, viewerUrl);
  assert.deepEqual(plain.events, ["viewer", "pdf"]);
  assert.equal(plain.context.warnings[0]?.kind, "unsupported");
  assert.equal(plain.guest.isConnected, false);
});

void test("the remote module enables print media before loading the viewer", async () => {
  const modern = fixture();
  modern.modules.set("@electron/remote", modern.bridge);
  assert.equal(remote(), modern.bridge);
  await renderPdf(modern.context, viewerUrl);
  assert.deepEqual(modern.events, ["bootstrap", "attach", "print", "viewer", "pdf", "detach"]);
  assert.equal(modern.context.warnings.length, 0);
  assert.equal(modern.guest.isConnected, false);
});

void test("a remote module with disabled APIs is treated as unavailable", () => {
  const disabled = fixture();
  disabled.modules.set("@electron/remote", {
    get webContents() { throw new Error("remote disabled"); },
  });
  assert.equal(remoteApi("webContents"), null);
});

void test("a throwing electron.remote getter still allows the separate module", () => {
  const { modules, bridge } = fixture();
  modules.set("electron", { get remote() { throw new Error("remote unavailable"); } });
  modules.set("@electron/remote", bridge);
  assert.equal(remote(), bridge);
  assert.equal(remoteApi("webContents"), bridge.webContents);
});

void test("a missing or disabled built-in API falls back independently", () => {
  const { modules, bridge } = fixture();
  modules.set("@electron/remote", bridge);
  const dialog = {};
  modules.set("electron", { remote: { dialog } });
  assert.equal(remoteApi("dialog"), dialog);
  assert.equal(remoteApi("webContents"), bridge.webContents);
  modules.set("electron", { remote: {
    get webContents() { throw new Error("webContents unavailable"); },
  } });
  assert.equal(remoteApi("webContents"), bridge.webContents);
});

void test("the built-in remote takes precedence and loading can be cancelled", async () => {
  const legacy = fixture();
  legacy.modules.set("electron", { remote: legacy.bridge });
  legacy.modules.set("@electron/remote", {});
  assert.equal(remote(), legacy.bridge);
  legacy.guest.navigate = () => legacy.controller.abort();
  await assert.rejects(renderPdf(legacy.context, viewerUrl), { name: "AbortError" });
  assert.equal(legacy.guest.isConnected, false);
});

void test("a failed navigation reports the cause without waiting for dom-ready", async () => {
  const failed = fixture();
  failed.guest.navigate = () => failed.guest.dispatchEvent(Object.assign(new Event("did-fail-load"), {
    isMainFrame: true, errorCode: -102, errorDescription: "ERR_CONNECTION_REFUSED",
  }));
  await assert.rejects(renderPdf(failed.context, viewerUrl), /ERR_CONNECTION_REFUSED/);
  assert.equal(failed.guest.isConnected, false);
});

void test("a silent webview times out and is removed", async () => {
  const silent = fixture();
  silent.guest.navigate = () => {};
  silent.context.settings.printTimeoutMs = 10;
  await assert.rejects(renderPdf(silent.context, viewerUrl), /timed out waiting for dom-ready/);
  assert.equal(silent.guest.isConnected, false);
});

void test("cancelling during print emulation detaches without a warning or error log", async () => {
  const { context, bridge, modules, events, controller } = fixture();
  modules.set("@electron/remote", bridge);
  const before = logHistory().length;
  bridge.webContents.fromId().debugger.sendCommand = async () => {
    controller.abort();
    throw new Error("guest destroyed");
  };
  await assert.rejects(renderPdf(context, viewerUrl), { name: "AbortError" });
  assert.deepEqual(events, ["bootstrap", "attach", "detach"]);
  assert.deepEqual(context.warnings, []);
  assert.ok(!logHistory().slice(before).some(line => line.includes("ERROR")));
});

void test("guest destruction while waiting for images preserves cancellation", async () => {
  const { context, guest, controller, events } = fixture();
  guest.executeJavaScript = async (code) => {
    if (code.includes("readyState")) return "complete";
    controller.abort();
    throw new Error("guest destroyed");
  };
  await assert.rejects(renderPdf(context, viewerUrl), { name: "AbortError" });
  assert.equal(guest.isConnected, false);
  assert.ok(!events.includes("pdf"));
});

void test("an image check failure without cancellation still fails the export", async () => {
  const { context, guest } = fixture();
  guest.executeJavaScript = async (code) => {
    if (code.includes("readyState")) return "complete";
    throw new Error("image check failed");
  };
  await assert.rejects(renderPdf(context, viewerUrl), /image check failed/);
});

void test("a typesetting timeout includes subframe failures before dom-ready", async () => {
  const { context, guest } = fixture();
  context.settings.printTimeoutMs = 10;
  guest.navigate = () => {
    guest.dispatchEvent(Object.assign(new Event("did-fail-load"), {
      isMainFrame: false, errorCode: -105, errorDescription: "ERR_NAME_NOT_RESOLVED",
    }));
    guest.dispatchEvent(new Event("dom-ready"));
  };
  guest.executeJavaScript = async () => "loading";
  await assert.rejects(renderPdf(context, viewerUrl), /typesetter did not finish.*ERR_NAME_NOT_RESOLVED/);
});
