// 服务端访问日志（2026-12-12 老k定）：页面照常由平台发，这里只异步记一行
// 到 Supabase lab-logs 的 site_requests 表，不阻塞、不改响应。
// 只记页面类路径，排除 api 和静态资源，避免刷爆日志。
// anon key 是公开钥匙，行级安全只许 INSERT（与实验室三站同一把）。
const SUPABASE_URL = "https://hrqlyfsvhjvggnwksbbs.supabase.co";
const ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhycWx5ZnN2aGp2Z2dud2tzYmJzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY5MjAxMTUsImV4cCI6MjExMjQ5NjExNX0.AEoTOytPuABEEOxeNewt5uNFExSm9HxKrExr49FlKE4";

export const config = {
  matcher: ["/((?!api/|_next/).*)"],
};

const PAGE_RE = /^(\/|.*\.html|\/robots\.txt|\/sitemap\.xml|\/llms(-full)?\.txt|\/rss\.xml|\/ads\.txt)$/;

export default function middleware(request, event) {
  try {
    const url = new URL(request.url);
    if (!PAGE_RE.test(url.pathname)) return;
    const row = {
      site: url.hostname,
      path: url.pathname,
      user_agent: (request.headers.get("user-agent") || "").slice(0, 500),
      referer: (request.headers.get("referer") || "").slice(0, 500) || null,
      country: request.headers.get("x-vercel-ip-country") || null,
    };
    event.waitUntil(
      fetch(SUPABASE_URL + "/rest/v1/site_requests", {
        method: "POST",
        headers: {
          apikey: ANON_KEY,
          Authorization: "Bearer " + ANON_KEY,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(row),
      }).catch(() => {})
    );
  } catch (e) {
    // 日志失败绝不影响页面
  }
}
