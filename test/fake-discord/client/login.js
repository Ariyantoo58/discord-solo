// Fake Discord login page script (browser side, test only). Plain ES2022, no modules.
(() => {
  "use strict";

  const readToken = () => {
    try {
      const raw = localStorage.getItem("token");
      if (!raw) return null;
      const value = JSON.parse(raw);
      return typeof value === "string" && value ? value : null;
    } catch {
      return null;
    }
  };

  const params = new URLSearchParams(location.search);
  const redirectTo = params.get("redirect_to");
  const ENV = window.GLOBAL_ENV || {};
  // A finished login goes to redirect_to (default /channels/@me), unless the test asked for another landing page
  // (real Discord landed a login on /quest-home on 2026-11-23).
  const landing = typeof ENV.LOGIN_LANDING === "string" && ENV.LOGIN_LANDING ? ENV.LOGIN_LANDING : null;
  const target = landing || (redirectTo && /^\/channels\/(@me|\d+)(\/\d+){0,2}$/.test(redirectTo) ? redirectTo : "/channels/@me");

  if (readToken()) {
    location.replace(target);
    return;
  }

  const hex = (bytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const superProperties = btoa(
    JSON.stringify({
      os: "Linux",
      browser: "Chrome",
      device: "",
      system_locale: "en-US",
      has_client_mods: false,
      browser_user_agent: navigator.userAgent,
      browser_version: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || "149.0.0.0",
      os_version: "",
      referrer: "",
      referring_domain: "",
      release_channel: "stable",
      client_build_number: 470000,
      client_event_source: null,
    })
  );

  const form = document.getElementById("login-form");
  const email = document.getElementById("email");
  const password = document.getElementById("password");
  const button = document.getElementById("submit");
  const error = document.getElementById("error");
  const captcha = document.getElementById("captcha");
  const captchaBox = document.getElementById("captcha-box");
  const mfaForm = document.getElementById("mfa-form");
  const mfaCode = document.getElementById("mfa-code");
  let pending = null;
  let busy = false;
  let mfaTicket = null;

  const finish = (token) => {
    localStorage.setItem("token", JSON.stringify(token));
    document.cookie = `__dcfduid=${hex(16)}; Path=/; Max-Age=31536000; SameSite=Lax`;
    document.body.dataset.state = "logged-in";
    location.replace(target);
  };

  const showError = (text) => {
    error.textContent = text;
    error.hidden = false;
  };
  const showCaptcha = () => {
    captchaBox.classList.remove("checked");
    captchaBox.setAttribute("aria-checked", "false");
    captcha.hidden = false;
    document.body.dataset.state = "captcha";
  };

  async function submit(captchaKey) {
    if (busy || !pending) return;
    busy = true;
    button.disabled = true;
    error.hidden = true;
    error.textContent = "";
    const body = {
      login: pending.login,
      password: pending.password,
      undelete: false,
      login_source: null,
      gift_code_sku_id: null,
    };
    if (captchaKey) body.captcha_key = captchaKey;
    try {
      const res = await fetch("/api/v9/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Super-Properties": superProperties,
          "X-Fingerprint": `${Date.now()}.${hex(8)}`,
          "X-Discord-Locale": "en-US",
          "X-Discord-Timezone": "Asia/Jakarta",
          "X-Debug-Options": "bugReporterEnabled",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.token === "string") {
        finish(data.token);
        return;
      }
      if (res.ok && data.mfa === true && typeof data.ticket === "string") {
        // Two-factor step: still on /login, no token yet (like Discord).
        mfaTicket = data.ticket;
        captcha.hidden = true;
        mfaForm.hidden = false;
        document.body.dataset.state = "mfa";
        return;
      }
      if (Array.isArray(data.captcha_key)) {
        showCaptcha();
        return;
      }
      captcha.hidden = true;
      const message =
        data?.errors?.login?._errors?.[0]?.message ||
        data?.errors?.password?._errors?.[0]?.message ||
        data?.message ||
        `Login failed (${res.status})`;
      document.body.dataset.state = "error";
      showError(message);
    } catch {
      showError("Network error, try again.");
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    pending = { login: email.value, password: password.value };
    captcha.hidden = true;
    submit(null);
  });

  mfaForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!mfaTicket || busy) return;
    busy = true;
    error.hidden = true;
    try {
      const res = await fetch("/api/v9/auth/mfa/totp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Super-Properties": superProperties },
        body: JSON.stringify({ code: mfaCode.value, ticket: mfaTicket, login_source: null, gift_code_sku_id: null }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.token === "string") {
        finish(data.token);
        return;
      }
      document.body.dataset.state = "mfa-error";
      showError(data?.message || `2FA failed (${res.status})`);
    } catch {
      showError("Network error, try again.");
    } finally {
      busy = false;
    }
  });

  captchaBox.addEventListener("click", () => {
    if (!pending || busy) return;
    captchaBox.classList.add("checked");
    captchaBox.setAttribute("aria-checked", "true");
    submit("fake-solved");
  });
  captchaBox.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") captchaBox.click();
  });

  document.body.dataset.state = "ready";
})();
