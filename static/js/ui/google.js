// Sign in with Google (Google Identity Services): verifies accounts, one Google account per Pitwall account.
// The server says whether it's on (/api/auth/config); the button hands us an ID token ("credential") that the
// server checks with Google. We never see a password, and the server keeps only a hash of the Google account id.
import { api } from "../net.js";

let cfg = null, gis = null;

export async function authConfig() {
  if (cfg) return cfg;
  try { cfg = await api("/api/auth/config"); } catch { return { google_client_id: null, google_signup_only: false }; }   // older server
  return cfg;
}

function loadGis() {
  if (!gis) gis = new Promise((res, rej) => {
    if (window.google?.accounts?.id) return res(window.google.accounts.id);
    const s = Object.assign(document.createElement("script"), { src: "https://accounts.google.com/gsi/client", async: true });
    s.onload = () => (window.google?.accounts?.id ? res(window.google.accounts.id) : rej(new Error("Google sign-in didn't load")));
    s.onerror = () => { gis = null; rej(new Error("Couldn't load Google sign-in (an ad blocker?)")); };
    document.head.append(s);
  });
  return gis;
}

/** Draw the Google button into el; onCredential(idToken) runs after the player picks their Google account.
 *  Resolves false when Google sign-in is off on this server. */
export async function googleButton(el, onCredential, text = "signin_with") {
  const { google_client_id: id } = await authConfig();
  if (!id) return false;
  const g = await loadGis();
  g.initialize({ client_id: id, callback: (r) => r && r.credential && onCredential(r.credential), ux_mode: "popup", auto_select: false });
  el.innerHTML = "";
  g.renderButton(el, { theme: "filled_black", size: "large", shape: "pill", text, width: Math.min(320, el.clientWidth || 320) });
  return true;
}
