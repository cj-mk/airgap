// "Open on your phone" (a QR code of this page's address) and installing the app.
import { qrSvg } from "./qr.js";

const $ = id => document.getElementById(id);
const address = location.origin + location.pathname.replace(/index\.html$/, "");
const dialog = $("share-dialog"), openButton = $("btn-share");

if (matchMedia("(pointer: coarse)").matches) openButton.textContent = "Open on another device";
openButton.onclick = () => {
  if (!$("share-qr").firstChild) $("share-qr").innerHTML = qrSvg(address);
  $("share-link").textContent = $("share-link").href = address;
  $("share-copied").textContent = "";
  dialog.showModal(); // a native dialog: traps focus, closes with Escape and gives focus back
};
$("btn-share-close").onclick = () => dialog.close();
dialog.onclick = e => { if (e.target === dialog) dialog.close(); }; // a click on the backdrop
$("btn-share-copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(address);
    $("share-copied").textContent = "Copied";
  } catch {
    getSelection().selectAllChildren($("share-link"));
    $("share-copied").textContent = "Press copy: the link is selected";
  }
};

// ---------- install ----------
const installed = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const installButton = $("btn-install");
let installPrompt = null;
addEventListener("beforeinstallprompt", e => {
  e.preventDefault(); // use our own button instead of the browser's banner
  installPrompt = e;
  installButton.hidden = installed();
});
installButton.onclick = async () => {
  const p = installPrompt;
  installPrompt = null; // each prompt can only be used once
  installButton.hidden = true;
  await p?.prompt();
};
addEventListener("appinstalled", () => (installButton.hidden = true));

// iPhones and iPads have no install prompt, only a menu item. (iPads say they're Macs, but have touch.)
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
$("ios-install").hidden = !apple || installed();
