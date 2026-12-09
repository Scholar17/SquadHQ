// Sends Squad HQ push notifications through Firebase Cloud Messaging.
//
// Run every few minutes by pg_cron (supabase/sql/013_push_schedule.sql). Each
// run claims whatever's due — claim_push_notifications() in
// supabase/sql/012_push_notifications.sql works it out from matches, RSVPs,
// MOTM votes and bills, and logs each one so it's only ever sent once —
// then delivers it to every device the player has registered.
//
// Secrets (Supabase Dashboard -> Edge Functions -> Secrets):
//   SQUAD_HQ_FIREBASE_KEY     the Firebase service account key JSON
//   PUSH_CRON_SECRET          any long random string; pg_cron sends it
//   APP_WEB_URL               optional, e.g. https://squad-hq.web.app — where
//                             tapping a web notification opens
//   WAQI_TOKEN                optional, the waqi.info token (same as the
//                             app's): without it, weather alerts are rain only
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Deploy with JWT verification OFF: pg_cron calls it with the project's
// publishable key (not a JWT), and the x-cron-secret check below is what
// guards it.

import { createClient } from "npm:@supabase/supabase-js@2";

type Due = {
  profile_id: string;
  title: string;
  body: string;
  route: string;
  web_only: boolean;
};

type PushToken = { token: string; profile_id: string; platform: string };

type ServiceAccount = {
  client_email: string;
  private_key: string;
  project_id: string;
};

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): ArrayBuffer {
  const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// OAuth access token for FCM, from a JWT signed with the service account.
async function fcmAccessToken(account: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = base64url(
    encoder.encode(
      JSON.stringify({
        iss: account.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      }),
    ),
  );
  const unsigned = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned)),
  );
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${base64url(signature)}`,
    }),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`OAuth failed: ${JSON.stringify(json)}`);
  return json.access_token as string;
}

type WeatherCheck = {
  match_id: string;
  latitude: number;
  longitude: number;
  kickoff_at: string;
};

// Like the app (open_meteo_data_source.dart): the UTC hour nearest kickoff.
function kickoffHour(kickoffAt: string): string {
  const time = new Date(kickoffAt);
  if (time.getUTCMinutes() >= 30) time.setUTCHours(time.getUTCHours() + 1);
  return `${time.toISOString().substring(0, 13)}:00`;
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} ${response.status}`);
  return await response.json();
}

// Chance of rain at the kick-off hour (Open-Meteo, no key).
async function rainChance(check: WeatherCheck): Promise<number | null> {
  const hour = kickoffHour(check.kickoff_at);
  const params = new URLSearchParams({
    latitude: check.latitude.toFixed(4),
    longitude: check.longitude.toFixed(4),
    hourly: "precipitation_probability",
    timeformat: "unixtime",
    start_hour: hour,
    end_hour: hour,
  });
  const body = (await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`)) as {
    hourly?: { precipitation_probability?: (number | null)[] };
  };
  const value = body.hourly?.precipitation_probability?.[0];
  return typeof value === "number" ? Math.round(value) : null;
}

// Earth distance in km (as LiveAirQuality.distanceBetween in the app).
function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

// The live reading at the nearest WAQI station, with the app's limits: within
// 25 km, measured in the last 6 hours. Null when there's none.
async function airQuality(
  check: WeatherCheck,
  token: string,
): Promise<{ aqi: number; pollutant: string | null } | null> {
  const point = `${check.latitude.toFixed(4)};${check.longitude.toFixed(4)}`;
  const body = (await fetchJson(
    `https://api.waqi.info/feed/geo:${point}/?token=${encodeURIComponent(token)}`,
  )) as {
    status?: string;
    data?: {
      aqi?: unknown;
      dominentpol?: string; // sic: WAQI's spelling
      time?: { iso?: string };
      city?: { geo?: number[] };
    };
  };
  const data = body.status === "ok" ? body.data : undefined;
  const geo = data?.city?.geo;
  const measuredAt = data?.time?.iso ? Date.parse(data.time.iso) : NaN;
  // An offline station reports "-".
  if (typeof data?.aqi !== "number" || !geo || geo.length < 2 || isNaN(measuredAt)) return null;
  if (distanceKm(check.latitude, check.longitude, geo[0], geo[1]) > 25) return null;
  if (Date.now() - measuredAt > 6 * 60 * 60 * 1000) return null;
  return { aqi: Math.round(data.aqi), pollutant: data.dominentpol ?? null };
}

// Saves the kick-off weather for each match whose alert time has come
// (supabase/migrations/064_weather_alerts.sql). A match whose forecast
// couldn't be fetched isn't saved, so the next run tries again.
// deno-lint-ignore no-explicit-any
async function checkWeather(supabase: any): Promise<void> {
  const { data, error } = await supabase.rpc("weather_checks_due");
  if (error) throw new Error(error.message);
  const checks = (data ?? []) as WeatherCheck[];
  const waqiToken = Deno.env.get("WAQI_TOKEN");
  for (const check of checks) {
    let rain: number | null;
    try {
      rain = await rainChance(check);
    } catch (error) {
      console.error(`Forecast for match ${check.match_id}: ${error}`);
      continue;
    }
    let air: Awaited<ReturnType<typeof airQuality>> = null;
    if (waqiToken) {
      try {
        air = await airQuality(check, waqiToken);
      } catch (error) {
        console.error(`Air quality for match ${check.match_id}: ${error}`);
      }
    }
    const { error: saveError } = await supabase.from("match_conditions").upsert(
      {
        match_id: check.match_id,
        rain_chance: rain,
        aqi: air?.aqi ?? null,
        aqi_pollutant: air?.pollutant ?? null,
      },
      { onConflict: "match_id", ignoreDuplicates: true },
    );
    if (saveError) console.error(`Saving weather for match ${check.match_id}: ${saveError.message}`);
  }
}

Deno.serve(async (request) => {
  // Refuse outright if the secret isn't set — otherwise a missing header
  // would "match" a missing secret.
  const cronSecret = Deno.env.get("PUSH_CRON_SECRET");
  if (!cronSecret || request.headers.get("x-cron-secret") !== cronSecret) {
    return new Response("Forbidden", { status: 403 });
  }

  // Sign in to FCM before claiming anything: claiming marks notifications
  // as sent, so a bad key must fail here, not after.
  let account: ServiceAccount;
  try {
    account = JSON.parse(Deno.env.get("SQUAD_HQ_FIREBASE_KEY") ?? "") as ServiceAccount;
  } catch {
    return Response.json(
      { error: "SQUAD_HQ_FIREBASE_KEY is missing or isn't the service account JSON" },
      { status: 500 },
    );
  }
  let accessToken: string;
  try {
    accessToken = await fcmAccessToken(account);
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  // Weather alerts (064): save the readings first so they're claimed below.
  // A weather API being down must not hold up the other pushes.
  try {
    await checkWeather(supabase);
  } catch (error) {
    console.error(`Weather check failed: ${error}`);
  }

  const { data: due, error } = await supabase.rpc("claim_push_notifications");
  if (error) return Response.json({ error: error.message }, { status: 500 });
  const notifications = (due ?? []) as Due[];
  if (notifications.length === 0) return Response.json({ sent: 0 });

  const profileIds = [...new Set(notifications.map((n) => n.profile_id))];
  const { data: tokenRows, error: tokenError } = await supabase
    .from("push_tokens")
    .select("token, profile_id, platform")
    .in("profile_id", profileIds);
  if (tokenError) return Response.json({ error: tokenError.message }, { status: 500 });
  const tokens = (tokenRows ?? []) as PushToken[];

  const webUrl = Deno.env.get("APP_WEB_URL")?.replace(/\/$/, "");
  const endpoint = `https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`;

  let sent = 0;
  const deadTokens: string[] = [];
  const sends: Promise<void>[] = [];

  for (const n of notifications) {
    for (const device of tokens) {
      if (device.profile_id !== n.profile_id) continue;
      if (n.web_only && device.platform !== "web") continue;
      const message = {
        token: device.token,
        notification: { title: n.title, body: n.body },
        data: { route: n.route },
        android: { notification: { channel_id: "squad_updates" } },
        webpush: {
          notification: { icon: "/icons/Icon-192.png" },
          // The web app uses hash routes (e.g. /#/wallet).
          ...(webUrl ? { fcm_options: { link: `${webUrl}/#${n.route}` } } : {}),
        },
      };
      sends.push(
        fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ message }),
        }).then(async (response) => {
          if (response.ok) {
            sent++;
            return;
          }
          const text = await response.text();
          // Uninstalled app / revoked permission: forget the token.
          if (response.status === 404 || text.includes("UNREGISTERED")) {
            deadTokens.push(device.token);
          } else {
            console.error(`FCM ${response.status}: ${text}`);
          }
        }),
      );
    }
  }
  await Promise.all(sends);

  if (deadTokens.length > 0) {
    await supabase.from("push_tokens").delete().in("token", deadTokens);
  }
  return Response.json({ claimed: notifications.length, sent, removed: deadTokens.length });
});
