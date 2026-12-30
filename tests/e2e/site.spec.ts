import { expect, test } from "@playwright/test";

const JOKES = ["Fixture joke one.", "Fixture joke two.", "Fixture joke three.", "Fixture joke four."];
const joke = (page: import("@playwright/test").Page) => page.locator(".joke-text");

test("shows a joke and the progress towards a million", async ({ page }) => {
  await page.goto("/jokes");
  await expect(joke(page)).toHaveText(new RegExp(JOKES.join("|")));
  await expect(page.getByText("4 jokes so far, 999,996 to go")).toBeVisible();
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "4");
  await expect(page.getByRole("heading", { name: "Best so far" })).toHaveCount(0);
});

test("saves a like, changes it, takes it back, and remembers it", async ({ page }) => {
  await page.goto("/j/4");
  await expect(joke(page)).toHaveText("Fixture joke three.");
  const like = page.getByRole("button", { name: "Like", exact: true }), dislike = page.getByRole("button", { name: "Dislike", exact: true });
  const press = async (button: typeof like) => {
    const [response] = await Promise.all([page.waitForResponse("**/vote"), button.click()]);
    expect(response.status()).toBe(200);
    return response.request().postDataJSON() as { joke: number; value: number; visitor: string };
  };
  const first = await press(like);
  expect(first).toMatchObject({ joke: 4, value: 1 });
  await expect(like).toHaveAttribute("aria-pressed", "true");
  expect(await press(dislike)).toEqual({ ...first, value: -1 });
  await expect(like).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  await expect(dislike).toHaveAttribute("aria-pressed", "true");
  expect(await press(dislike)).toEqual({ ...first, value: 0 });
  await page.reload();
  await expect(dislike).toHaveAttribute("aria-pressed", "false");
});

test("says so when a vote is not saved, and takes the mark off", async ({ page }) => {
  await page.route("**/vote", (route) => route.abort());
  await page.goto("/j/4");
  const like = page.getByRole("button", { name: "Like", exact: true });
  await like.click();
  await expect(page.getByText("Your vote wasn't saved.")).toBeVisible();
  await expect(like).toHaveAttribute("aria-pressed", "false");
});

test("reports a joke with a reason, and says so if it fails", async ({ page }) => {
  await page.goto("/j/4");
  await expect(joke(page)).toHaveText("Fixture joke three.");
  const open = page.getByRole("button", { name: "Report joke" }), dialog = page.getByRole("dialog", { name: "What's wrong with this joke?" });
  await open.click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
  await open.click();
  const send = dialog.getByRole("button", { name: "Report joke" });
  await send.click();
  await expect(dialog.getByText("Choose a reason first.")).toBeVisible();
  await expect(dialog.getByRole("radio")).toHaveCount(2);
  await dialog.getByLabel("It isn't family-friendly").check();
  await page.route("**/vote", (route) => route.abort());
  await send.click();
  await expect(dialog.getByText("Your report wasn't sent.")).toBeVisible();
  await page.unroute("**/vote");
  const [response] = await Promise.all([page.waitForResponse("**/vote"), send.click()]);
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ joke: 4, report: "not_family_friendly" });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Thanks. Your report was sent.")).toBeVisible();
  await expect(open).toBeFocused();
});

test("Next joke shows a different joke without moving the button", async ({ page }) => {
  await page.goto("/jokes");
  const next = page.getByRole("button", { name: "Next joke" });
  const before = await joke(page).textContent();
  const position = await next.boundingBox();
  await next.click();
  await expect(joke(page)).not.toHaveText(before!);
  expect(await next.boundingBox()).toEqual(position);
});

test("Return and Space show the next joke, and N does nothing", async ({ page, isMobile }) => {
  test.skip(isMobile, "phones have no keyboard");
  await page.goto("/jokes");
  await expect(page.getByRole("button", { name: "Next joke" })).toBeFocused();
  await expect(page.getByText(/press n/i)).toHaveCount(0);
  for (const key of ["Enter", "Space"]) {
    const before = await joke(page).textContent();
    await page.keyboard.press(key);
    await expect(joke(page)).not.toHaveText(before!);
  }
  const before = await joke(page).textContent();
  await page.keyboard.press("n");
  await page.waitForTimeout(300);
  await expect(joke(page)).toHaveText(before!);
});

test("a public address shows every page, and the rankings for an unknown one", async ({ page, baseURL }) => {
  // Serves the same site under a public address.
  await page.route("http://jokes.test/**", async (route) => {
    const response = await route.fetch({ url: route.request().url().replace("http://jokes.test", baseURL!) });
    await route.fulfill({ response });
  });
  for (const path of ["/", "/nothing-here"]) {
    await page.goto(`http://jokes.test${path}`);
    await expect(page.getByRole("heading", { name: "Which AI writes the best original jokes? V1" })).toBeVisible();
    await expect(page).toHaveTitle("AI Jokes");
    await expect(page.getByRole("banner").getByRole("link")).toHaveText(["AI Jokes", "Rankings", "Jokes", "Top 10", "Statistics"]);
  }
  const footer = page.getByRole("contentinfo").getByRole("link");
  expect(await footer.evaluateAll((links) => links.map((a) => (a as HTMLAnchorElement).href))).toEqual(["https://tylerpeek.com/projects/", "https://github.com/tpeek/jokebench", "https://ko-fi.com/tpeek"]);
  await page.getByRole("link", { name: "Statistics" }).click();
  await expect(page.locator(".hero-figure strong")).toHaveText("4");
  await page.getByRole("link", { name: "Jokes", exact: true }).click();
  await expect(joke(page)).toBeVisible();
  // This build has no address to send votes to.
  await expect(page.getByRole("button", { name: "Like", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Report joke" })).toHaveCount(0);
});

test("statistics page loads, also as a direct link", async ({ page }) => {
  await page.goto("/stats");
  await expect(page.getByRole("heading", { name: "Statistics" })).toBeVisible();
  await expect(page).toHaveTitle("Statistics | AI Jokes");
  await expect(page.locator(".hero-figure strong")).toHaveText("4");
  await expect(page.getByRole("rowheader", { name: "4 other models" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Average rating by writer" })).toContainText("2.25");
});

test("statistics of a small collection show the generator's own figures", async ({ page }) => {
  await page.route("**/data/stats.json", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), collection: undefined } });
  });
  await page.goto("/stats");
  await expect(page.getByRole("heading", { name: "Strategies" })).toBeVisible();
});

test("the home page ranks the models and opens a model's jokes", async ({ page, isMobile }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "The top 2" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Rankings" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("First model joke.")).toBeVisible();
  const second = page.getByText("Second model joke.");
  await expect(second).toBeHidden();
  const row = page.locator("summary", { hasText: "Beta 2" });
  await expect(row).toContainText("40");
  if (isMobile) await row.click();
  else { await row.focus(); await page.keyboard.press("Space"); }
  await expect(second).toBeVisible();
  await expect(page.getByText("answers from Beta 2 and Gamma 3, so we asked again")).toBeVisible();
  await page.getByText("Show all 1").click();
  await expect(page.getByRole("rowheader", { name: /Gamma 3/ })).toBeVisible();
  await page.getByRole("link", { name: "Jokes", exact: true }).click();
  await expect(page).toHaveURL(/\/jokes$/);
  await expect(page).toHaveTitle("Jokes | AI Jokes");
  await expect(joke(page)).toBeVisible();
});

test("the top 10 lists the ten best jokes in order, and each opens on its own", async ({ page }) => {
  await page.route("**/data/best.json", (route) => route.fulfill({ json: [[4, "Fixture joke three."], ...Array.from({ length: 11 }, (_, i) => [100 + i, `Best joke ${i + 2}.`])] }));
  await page.goto("/top");
  await expect(page.getByRole("heading", { name: "Top 10 jokes" })).toBeVisible();
  await expect(page).toHaveTitle("Top 10 | AI Jokes");
  await expect(page.getByRole("link", { name: "Top 10" })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".top-joke")).toHaveText(["Fixture joke three.", ...Array.from({ length: 9 }, (_, i) => `Best joke ${i + 2}.`)]);
  await page.getByRole("link", { name: "Fixture joke three." }).click();
  await expect(page).toHaveURL(/\/j\/4$/);
  await expect(joke(page)).toHaveText("Fixture joke three.");
  await page.goBack();
  await expect(page.locator(".top-joke")).toHaveCount(10);
});

test("the top 10 says so when it is empty or cannot be loaded", async ({ page }) => {
  await page.route("**/data/best.json", (route) => route.abort());
  await page.goto("/top");
  await expect(page.getByText("Can't load this right now")).toBeVisible();
  await page.unroute("**/data/best.json");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(".top-joke")).toHaveText(["Fixture joke three."]);
  await page.route("**/data/best.json", (route) => route.fulfill({ json: [] }));
  await page.reload();
  await expect(page.getByText("No jokes have been ranked yet.")).toBeVisible();
});

test("the rankings say so when it cannot be loaded", async ({ page }) => {
  await page.route("**/data/jokebench.json", (route) => route.abort());
  await page.goto("/");
  await expect(page.getByText("Can't load this right now")).toBeVisible();
  await page.unroute("**/data/jokebench.json");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "The top 2" })).toBeVisible();
});

test("says so when jokes cannot be loaded", async ({ page }) => {
  await page.route("**/data/**", (route) => route.abort());
  await page.goto("/jokes");
  await expect(page.getByText("Can't load this right now")).toBeVisible();
  await page.unroute("**/data/**");
  await page.getByRole("button", { name: "Try another joke" }).click();
  await expect(joke(page)).toBeVisible();
});

test("fits a phone screen without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/jokes");
  await expect(joke(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "The top 2" })).toBeVisible();
  await page.getByText("Show all 1").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.goto("/top");
  await expect(page.locator(".top-joke")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.goto("/stats");
  await expect(page.getByRole("heading", { name: "Statistics" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
});
