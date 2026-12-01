import { appendFileSync, readFileSync } from "node:fs";

const fixtures = JSON.parse(readFileSync(process.env.MAGPIE_TEST_FIXTURES, "utf8"));

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  const headers = new Headers(init.headers);
  if (url === "https://models.opencode.ai/catalog.json") {
    appendFileSync(fixtures.requestsFile, `${JSON.stringify({ url })}\n`);
    return response({ models: fixtures.catalog, providers: {} });
  }
  if (url === "https://ai.uniontech.com/api/me/quota") {
    const account = fixtures.accounts.find((item) =>
      headers.get("authorization") === `Bearer ${item.systemToken}`
    );
    if (!account) return response({ detail: "invalid fixture token" }, 401);
    appendFileSync(fixtures.requestsFile, `${JSON.stringify({ url, jobId: account.jobId })}\n`);
    return response({
      user: {
        job_id: account.jobId,
        email: account.email,
        display_name: account.name,
      },
      groups: [{
        key: "domestic",
        models: account.models,
        remaining_daily_percent: account.dailyRemaining,
        remaining_monthly_percent: account.monthlyRemaining,
      }],
    });
  }
  const account = fixtures.accounts.find((item) =>
    (url === `https://ai.uniontech.com/${item.jobId}/v1/chat/completions` ||
      url === `https://ai.uniontech.com/${item.jobId}/v1/models`) &&
    headers.get("authorization") === `Bearer ${item.apiKey}`
  );
  if (account) {
    appendFileSync(fixtures.requestsFile, `${JSON.stringify({ url, jobId: account.jobId })}\n`);
    if (url.endsWith("/v1/models")) {
      return response({ data: (account.models ?? []).map((id) => ({ id })) });
    }
    return response({
      choices: [{ message: { role: "assistant", content: account.jobId } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  }
  throw new Error(`Unexpected test request: ${url}`);
};
