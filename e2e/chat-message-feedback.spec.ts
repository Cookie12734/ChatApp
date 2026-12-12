import { expect, test, type Locator, type Page } from "@playwright/test";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { createTRPCClient, httpLink } from "@trpc/client";
import superjson from "superjson";
import type { AppRouter } from "../src/server/api/root";
import { createRateLimitKey } from "../src/server/rate-limit-policy";
import { createMatchingTopicVector } from "../src/features/chat/server/matching-content";
import {
  getChatEventRecord,
  publishChatEvent,
} from "../src/server/chat-events";

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const runId = `${Date.now()}-${process.pid}`;
const userIdRunId = runId.replaceAll("-", "_");
const password = "Connect-e2e-123";
const ownerEmail = `codex-e2e-owner-${runId}@example.com`;
const memberEmail = `codex-e2e-member-${runId}@example.com`;
const serverName = `Codex E2E ${runId}`;

let ownerId = "";
let memberId = "";
let serverId = "";
let channelId = "";
let groupId = "";
const chatEventIds: bigint[] = [];

async function login(page: Page, email = ownerEmail) {
  // Each case exercises login independently for this run's synthetic users.
  await prisma.rateLimitBucket.deleteMany({
    where: { key: createRateLimitKey("auth:login:email", email) },
  });
  const callbackUrl = `/?serverId=${serverId}`;
  await page.goto(`/auth/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  await page.getByLabel("メールアドレス").fill(email);
  await page.getByLabel("パスワード").fill(password);
  await page.getByRole("button", { name: "ログイン", exact: true }).click();
  await expect(page.locator("textarea[data-chat-input]")).toBeEnabled({
    timeout: 15_000,
  });
}

function apiClient(page: Page) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: "http://localhost:3000/api/trpc",
        transformer: superjson,
        headers: async () => ({
          cookie: (await page.context().cookies())
            .map(({ name, value }) => `${name}=${value}`)
            .join("; "),
        }),
      }),
    ],
  });
}

async function openGroup(page: Page) {
  if (
    !(await page
      .getByRole("button", { name: "グループDMを開く", exact: true })
      .isVisible())
  ) {
    await page.goto("/");
  }
  await page
    .getByRole("button", { name: "グループDMを開く", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "グループDM", exact: true });
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toBeVisible();
  return dialog;
}

async function openAttachmentConversation(
  page: Page,
  kind: "direct" | "server",
) {
  await login(page);
  if (kind === "direct") {
    await page.goto("/");
    await page
      .getByRole("button", { name: /E2E Member/ })
      .first()
      .click();
  }
  await expect(page.locator("textarea[data-chat-input]")).toBeEnabled();
}

async function chooseAttachmentFiles(
  page: Page,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
) {
  const trigger = page.getByRole("button", { name: "添付を追加", exact: true });
  await trigger.focus();
  await trigger.press("Enter");
  const upload = page.getByRole("menuitem", {
    name: "ファイルをアップロード",
    exact: true,
  });
  await expect(upload).toBeFocused();
  const chooser = page.waitForEvent("filechooser");
  await upload.press("Enter");
  await (await chooser).setFiles(files);
}

async function cleanPickerAttachments(prefix: string) {
  const attachments = await prisma.messageAttachment.findMany({
    where: { uploaderId: ownerId, fileName: { startsWith: prefix } },
    select: { id: true, directMessageId: true, serverMessageId: true },
  });
  const directIds = attachments.flatMap(({ directMessageId }) =>
    directMessageId ? [directMessageId] : [],
  );
  const serverIds = attachments.flatMap(({ serverMessageId }) =>
    serverMessageId ? [serverMessageId] : [],
  );
  await prisma.directMessage.deleteMany({ where: { id: { in: directIds } } });
  await prisma.serverMessage.deleteMany({ where: { id: { in: serverIds } } });
  await prisma.messageAttachment.deleteMany({
    where: { id: { in: attachments.map(({ id }) => id) } },
  });
}

test.describe.configure({ mode: "serial" });

test("サーバーメンバーからサーバープロフィールを開ける", async ({ page }) => {
  await login(page);
  const member = page
    .getByRole("complementary", { name: "メンバー一覧" })
    .getByRole("button", {
      name: "E2E Memberのプロフィールを開く",
      exact: true,
    });
  await expect(member).toBeVisible();
  await member.click();
  const profile = page.getByRole("dialog", { name: "プロフィール" });
  await expect(
    profile.getByRole("heading", { name: "E2E Member", exact: true }),
  ).toBeVisible();
});

test("プロフィールとサーバーのアイコン更新を同じURLで読み直せる", async ({
  page,
}) => {
  await login(page);
  const owner = await prisma.user.findUniqueOrThrow({
    where: { id: ownerId },
    select: { userId: true, image: true },
  });
  const server = await prisma.chatServer.findUniqueOrThrow({
    where: { id: serverId },
    select: { image: true },
  });
  const serverIcon = `/api/servers/${serverId}/icon`;
  const endpoints = [
    { upload: "/api/profile/icon", read: `/api/profile/icon/${owner.userId}` },
    { upload: serverIcon, read: serverIcon },
  ];

  try {
    for (const color of ["red", "blue"]) {
      const buffer = await sharp({
        create: { width: 2, height: 2, channels: 3, background: color },
      })
        .png()
        .toBuffer();

      for (const { upload, read } of endpoints) {
        const result = await page.request.post(upload, {
          multipart: {
            icon: { name: "icon.png", mimeType: "image/png", buffer },
          },
        });
        expect(result.ok()).toBe(true);
        const icon = await page.evaluate(async (url) => {
          const response = await fetch(url);
          return {
            cache: response.headers.get("cache-control"),
            bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
          };
        }, read);
        expect(icon.cache).toContain("no-store");
        expect(icon.bytes).toEqual([...buffer]);
      }
    }
  } finally {
    await prisma.user.update({
      where: { id: ownerId },
      data: { image: owner.image },
    });
    await prisma.chatServer.update({
      where: { id: serverId },
      data: { image: server.image },
    });
  }
});

test("双方向ブロックでサーバープロフィールを伏せ、メンバー管理を維持する", async ({
  page,
}) => {
  const where = { serverId_userId: { serverId, userId: memberId } };
  const [originalMembership, originalUser] = await Promise.all([
    prisma.serverMember.findUniqueOrThrow({
      where,
      select: { bio: true, nickname: true },
    }),
    prisma.user.findUniqueOrThrow({
      where: { id: memberId },
      select: { lastSeenAt: true, presenceStatus: true, userId: true },
    }),
  ]);
  const nickname = `private_${userIdRunId.slice(-20)}`;
  const bio = `private-server-bio-${runId}`;
  try {
    await prisma.serverMember.update({ where, data: { nickname, bio } });
    await prisma.user.update({
      where: { id: memberId },
      data: { presenceStatus: "DND", lastSeenAt: new Date() },
    });
    await login(page);
    const client = apiClient(page);
    const visible = (await client.server.getMembers.query({ serverId })).find(
      ({ userId }) => userId === memberId,
    );
    expect(visible).toMatchObject({
      bio,
      nickname,
      user: { presenceStatus: "DND" },
    });

    for (const [blockerId, blockedId] of [
      [ownerId, memberId],
      [memberId, ownerId],
    ] as const) {
      const block = await prisma.userBlock.create({
        data: { blockerId, blockedId },
      });
      try {
        const members = await client.server.getMembers.query({ serverId });
        const hidden = members.find(({ userId }) => userId === memberId);
        expect(hidden).toMatchObject({
          id: visible!.id,
          role: "MEMBER",
          bio: null,
          nickname: null,
          user: {
            id: memberId,
            name: "E2E Member",
            presenceStatus: "INVISIBLE",
          },
        });
        expect(hidden!.user).not.toHaveProperty("lastSeenAt");
        await expect(
          client.profile.getByUserId.query({
            serverId,
            userId: originalUser.userId,
          }),
        ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });

        await page.reload();
        const roster = page.getByRole("complementary", {
          name: "メンバー一覧",
        });
        const member = roster.getByRole("button", {
          name: "E2E Memberのプロフィールを開く",
          exact: true,
        });
        await expect(member).toBeVisible();
        await expect(member).toContainText("オフライン");
        await expect(roster.getByText(nickname, { exact: true })).toHaveCount(
          0,
        );
        await expect(roster.getByLabel("E2E Memberのロール")).toBeEnabled();
        await member.click();
        await expect(
          page.getByRole("dialog", { name: "プロフィール" }).getByRole("alert"),
        ).toContainText("プロフィールを表示できませんでした。");
        await page.keyboard.press("Escape");
      } finally {
        await prisma.userBlock.delete({ where: { id: block.id } });
      }
    }
    expect(
      (await client.server.getMembers.query({ serverId })).find(
        ({ userId }) => userId === memberId,
      ),
    ).toMatchObject({ bio, nickname });
    await page.reload();
    await expect(
      page
        .getByRole("complementary", { name: "メンバー一覧" })
        .getByRole("button", {
          name: `${nickname}のプロフィールを開く`,
          exact: true,
        }),
    ).toBeVisible();
  } finally {
    await prisma.serverMember.update({ where, data: originalMembership });
    await prisma.user.update({
      where: { id: memberId },
      data: {
        lastSeenAt: originalUser.lastSeenAt,
        presenceStatus: originalUser.presenceStatus,
      },
    });
  }
});

test("拒否されたログイン試行は全体枠を消費せず別ユーザーがログインできる", async ({
  page,
}) => {
  await login(page);
  const globalKey = createRateLimitKey("auth:login:global", "credentials");
  const before = await prisma.rateLimitBucket.findUniqueOrThrow({
    where: { key: globalKey },
  });
  const csrf = (await (await page.request.get("/api/auth/csrf")).json()) as {
    csrfToken: string;
  };
  const email = `missing-rate-${runId}@example.com`;
  let lastUrl = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await page.request.post("/api/auth/callback/credentials", {
      form: {
        csrfToken: csrf.csrfToken,
        email,
        password: "invalid-password",
        callbackUrl: "http://localhost:3000/",
      },
      headers: { "X-Auth-Return-Redirect": "1" },
    });
    lastUrl = ((await response.json()) as { url: string }).url;
  }
  expect(lastUrl).toContain("code=rate_limited");
  const after = await prisma.rateLimitBucket.findUniqueOrThrow({
    where: { key: globalKey },
  });
  expect(after.count - before.count).toBe(8);
  await page.context().clearCookies();
  await login(page, memberEmail);
});

test("添付APIはJSONとURLの容量上限を守り通常のリンクを送信できる", async ({
  page,
}) => {
  await login(page);
  const oversized = await page.request.post("/api/attachments", {
    data: { url: `https://example.com/${"a".repeat(16 * 1024)}` },
  });
  expect(oversized.status()).toBe(413);
  for (const url of [
    `https://example.com/${"a".repeat(4096)}`,
    `https://example.com/${"あ".repeat(500)}`,
  ]) {
    const response = await page.request.post("/api/attachments", {
      data: { url },
    });
    expect(response.status()).toBe(400);
  }
  const url = `https://example.com/security-${runId}`;
  const response = await page.request.post("/api/attachments", {
    data: { url },
  });
  expect(response.status()).toBe(200);
  const { attachment } = (await response.json()) as {
    attachment: { id: string };
  };
  try {
    expect(
      await prisma.messageAttachment.findUniqueOrThrow({
        where: { id: attachment.id },
        select: { externalUrl: true, uploaderId: true },
      }),
    ).toEqual({ externalUrl: url, uploaderId: ownerId });
  } finally {
    await prisma.messageAttachment.deleteMany({
      where: { id: attachment.id },
    });
  }
});

test("保存済みDMは表示可能な相手から件数上限まで取得する", async ({ page }) => {
  await login(page);
  const client = apiClient(page);
  const peer = await prisma.user.create({
    data: { userId: `saved_${userIdRunId}` },
  });
  const savedAt = Date.now();
  const visible = await prisma.directMessage.create({
    data: {
      senderId: memberId,
      receiverId: ownerId,
      content: "visible bookmark",
      savedBy: { create: { userId: ownerId, createdAt: new Date(savedAt) } },
    },
  });
  try {
    for (const [senderId, receiverId] of [
      [ownerId, peer.id],
      [peer.id, ownerId],
    ] as const) {
      await prisma.directMessage.create({
        data: {
          senderId,
          receiverId,
          content: "newer bookmark",
          savedBy: {
            create: { userId: ownerId, createdAt: new Date(savedAt + 1000) },
          },
        },
      });
    }
    for (const [blockerId, blockedId] of [
      [ownerId, peer.id],
      [peer.id, ownerId],
    ] as const) {
      const block = await prisma.userBlock.create({
        data: { blockerId, blockedId },
      });
      try {
        const saved = await client.chat.getSavedMessages.query({
          kind: "DIRECT",
          limit: 1,
        });
        expect(saved.items.map(({ id }) => id)).toEqual([visible.id]);
      } finally {
        await prisma.userBlock.delete({ where: { id: block.id } });
      }
    }
  } finally {
    await prisma.directMessage.delete({ where: { id: visible.id } });
    await prisma.user.delete({ where: { id: peer.id } });
  }
});

test("横断検索は入力を間引き、日本語変換の確定後だけ検索する", async ({
  page,
}) => {
  await page.clock.install();
  await login(page);
  await page.getByRole("button", { name: "横断検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
  const input = dialog.getByPlaceholder("キーワード", { exact: true });
  await expect(input).toBeVisible();
  const searches: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    const names = url.pathname.split("/").at(-1)?.split(",") ?? [];
    const index = names.indexOf("chat.searchMessages");
    if (index < 0) return;
    const data = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
      string,
      { json?: { query?: string } }
    >;
    searches.push(data[String(index)]?.json?.query ?? "");
  });
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await input.fill("debounce-a");
  await page.clock.runFor(150);
  await input.fill("debounce-ab");
  await page.clock.runFor(150);
  await input.fill("debounce-abc");
  await page.clock.runFor(299);
  expect(searches).toEqual([]);
  await page.clock.runFor(100);
  await expect(dialog.getByText("検索中…", { exact: true })).toBeVisible();
  // Flush the batch timer registered after React commits the debounced query.
  await page.clock.runFor(1);
  await expect.poll(() => searches).toEqual(["debounce-abc"]);

  await input.dispatchEvent("compositionstart", { data: "" });
  await input.fill("にほん");
  await page.clock.runFor(500);
  expect(searches).toEqual(["debounce-abc"]);
  await input.fill("日本語");
  await input.dispatchEvent("compositionend", { data: "日本語" });
  await page.clock.runFor(299);
  expect(searches).toEqual(["debounce-abc"]);
  await page.clock.runFor(100);
  await expect(dialog.getByText("検索中…", { exact: true })).toBeVisible();
  await page.clock.runFor(1);
  await expect.poll(() => searches).toEqual(["debounce-abc", "日本語"]);

  await input.fill("cancelled-search");
  await page.keyboard.press("Escape");
  await page.clock.runFor(500);
  expect(searches).toEqual(["debounce-abc", "日本語"]);
});

test("ユーザー検索では応答待ちや古い応答で別の人への申請を表示しない", async ({
  page,
}) => {
  const [suggestion, match] = await prisma.$transaction([
    prisma.user.create({
      data: {
        userId: `rec_${userIdRunId}`,
        name: "E2E Suggested Person",
        serverMemberships: { create: { serverId } },
      },
    }),
    prisma.user.create({
      data: { userId: `match_${userIdRunId}`, name: "E2E Search Match" },
    }),
  ]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await login(page);
    await page.getByRole("button", { name: "横断検索", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
    await dialog.getByRole("tab", { name: "ユーザー", exact: true }).click();
    const suggestedPerson = dialog.getByText("E2E Suggested Person", {
      exact: true,
    });
    const matchingPerson = dialog.getByText("E2E Search Match", {
      exact: true,
    });
    const apply = dialog.getByRole("button", { name: "申請", exact: true });
    const input = dialog.getByPlaceholder("名前・ユーザーID");
    await expect(suggestedPerson).toBeVisible();
    await expect(apply).toHaveCount(1);

    const searchUrl = /\/api\/trpc\/[^?]*friend\.searchUsers/;
    await page.route(
      searchUrl,
      async (route) => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const started = page.waitForRequest(searchUrl);
    await input.fill(match.userId);
    const olderRequest = await started;
    await expect(suggestedPerson).toHaveCount(0);
    await expect(apply).toHaveCount(0);
    // Render the newer result before releasing the response for the previous ID.
    const newerResponse = page.waitForResponse(
      (response) =>
        searchUrl.test(response.url()) && response.request() !== olderRequest,
    );
    await input.fill(suggestion.userId);
    expect((await newerResponse).ok()).toBe(true);
    await expect(suggestedPerson).toBeVisible();
    const lateResponse = page.waitForResponse(
      (response) => response.request() === olderRequest,
    );
    release();
    expect((await lateResponse).ok()).toBe(true);
    await expect(suggestedPerson).toBeVisible();
    await expect(matchingPerson).toHaveCount(0);
    await expect(apply).toHaveCount(1);

    await input.fill(match.userId);
    await expect(matchingPerson).toBeVisible();
    await expect(suggestedPerson).toHaveCount(0);
    await expect(apply).toHaveCount(1);

    await input.fill("");
    await expect(suggestedPerson).toBeVisible();
    await expect(matchingPerson).toHaveCount(0);
    await expect(apply).toHaveCount(1);
  } finally {
    release();
    await prisma.user.deleteMany({
      where: { id: { in: [suggestion.id, match.id] } },
    });
  }
});

test("公開サーバーの人数条件が無効な間は古い参加先を表示しない", async ({
  page,
}) => {
  const server = await prisma.chatServer.create({
    data: {
      name: `range_${runId}`,
      visibility: "PUBLIC",
      createdById: memberId,
      members: { create: { userId: memberId, role: "OWNER" } },
    },
  });
  try {
    await login(page);
    await page.getByRole("button", { name: "横断検索", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
    await dialog.getByPlaceholder("キーワード").fill(server.name);
    await dialog.getByRole("tab", { name: "公開サーバー" }).click();
    const join = dialog.getByRole("button", { name: "参加", exact: true });
    await expect(dialog.getByText(server.name, { exact: true })).toBeVisible();
    await expect(join).toBeEnabled();

    const min = dialog.getByLabel("最小人数");
    await min.fill("251");
    await expect(join).toHaveCount(0);
    await expect(dialog.getByRole("alert")).toHaveText(
      "人数は1〜250の整数で指定してください。",
    );
    await dialog.getByLabel("最大人数").fill("1");
    await min.fill("2");
    await expect(dialog.getByRole("alert")).toHaveText(
      "最小人数は最大人数以下にしてください。",
    );
    await expect(join).toHaveCount(0);
    await min.fill("1");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await expect(dialog.getByText(server.name, { exact: true })).toBeVisible();
    await expect(join).toBeEnabled();
  } finally {
    await prisma.chatServer.delete({ where: { id: server.id } });
  }
});

test("公開サーバー検索が失敗しても条件を保って再試行し、0件と区別できる", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "横断検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
  const query = `missing_${userIdRunId}`;
  await dialog.getByPlaceholder("キーワード").fill(query);
  const endpoint = /\/api\/trpc\/[^?]*server\.searchPublic/;
  await page.route(endpoint, (route) => route.abort("connectionreset"));
  await dialog.getByRole("tab", { name: "公開サーバー" }).click();
  const empty = dialog.getByText("一致する公開サーバーはありません。", {
    exact: true,
  });
  await expect(dialog.getByText("検索中…", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveText(
    "公開サーバーの検索に失敗しました。",
    { timeout: 15_000 },
  );
  await expect(empty).toHaveCount(0);
  await page.unroute(endpoint);
  await dialog
    .getByRole("button", { name: "再試行", exact: true })
    .press("Enter");
  await expect(empty).toBeVisible();
  await expect(dialog.getByPlaceholder("名前・説明・テーマ")).toHaveValue(
    query,
  );
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  // An invalid filter disables the query even if an empty result is cached.
  await dialog.getByLabel("最小人数").fill("251");
  await expect(empty).toHaveCount(0);
});

test("メッセージ検索の変換中と応答待ちに前の会話を開く操作が残らない", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "横断検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
  const input = dialog.getByPlaceholder("キーワード", { exact: true });
  await input.fill("履歴メッセージ");
  const previous = dialog
    .getByRole("button")
    .filter({ hasText: "履歴メッセージ 36" });
  const more = dialog.getByRole("button", { name: "さらに表示", exact: true });
  await expect(previous).toBeEnabled();
  await expect(more).toBeEnabled();

  const endpoint = /\/api\/trpc\/[^?]*chat\.searchMessages/;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    endpoint,
    async (route) => {
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await input.dispatchEvent("compositionstart");
    await input.fill("履歴メッセージ 2");
    await expect(previous).toHaveCount(0);
    await expect(more).toHaveCount(0);
    const started = page.waitForRequest(endpoint);
    await input.dispatchEvent("compositionend");
    await started;
    await expect(previous).toHaveCount(0);
    await expect(more).toHaveCount(0);
  } finally {
    release();
  }
  const current = dialog
    .getByRole("button")
    .filter({ hasText: "履歴メッセージ 29" });
  await expect(current).toBeEnabled();
  await expect(previous).toHaveCount(0);
  await current.press("Enter");
  await expect(dialog).toHaveCount(0);
});

test("メッセージ検索は失敗と0件を区別し、同じキーワードで再試行できる", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "横断検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
  const input = dialog.getByPlaceholder("キーワード", { exact: true });
  const empty = dialog.getByText("一致するメッセージはありません。", {
    exact: true,
  });
  await expect(empty).toHaveCount(0);
  const endpoint = /\/api\/trpc\/[^?]*chat\.searchMessages/;
  await page.route(endpoint, (route) => route.abort("connectionreset"));
  const keyword = `missing_${userIdRunId}`;
  await input.fill(keyword);
  await expect(dialog.getByText("検索中…", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveText(
    "メッセージ検索に失敗しました。",
    { timeout: 15_000 },
  );
  await expect(empty).toHaveCount(0);
  await page.unroute(endpoint);
  await dialog
    .getByRole("button", { name: "再試行", exact: true })
    .press("Enter");
  await expect(empty).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(input).toHaveValue(keyword);
});

test("ユーザー検索は通信失敗を0件と区別し、同じ条件で再試行できる", async ({
  page,
}) => {
  await login(page);
  await page.getByRole("button", { name: "横断検索", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "横断検索", exact: true });
  await dialog.getByRole("tab", { name: "ユーザー", exact: true }).click();
  const searchUrl = /\/api\/trpc\/[^?]*friend\.searchUsers/;
  await page.route(searchUrl, (route) => route.abort("connectionreset"));
  const input = dialog.getByPlaceholder("名前・ユーザーID");
  const query = `missing_${userIdRunId}`;
  await input.fill(query);
  await expect(dialog.getByText("検索中…", { exact: true })).toBeVisible();
  const empty = dialog.getByText("一致するユーザーはいません。", {
    exact: true,
  });
  await expect(empty).toHaveCount(0);
  // Allow the normal automatic retries to finish before attempting a manual retry.
  await expect(dialog.getByRole("alert")).toHaveText(
    "ユーザー検索に失敗しました。",
    { timeout: 15_000 },
  );
  await expect(empty).toHaveCount(0);

  await page.unroute(searchUrl);
  const response = page.waitForResponse(searchUrl);
  await dialog
    .getByRole("button", { name: "再試行", exact: true })
    .press("Enter");
  expect((await response).ok()).toBe(true);
  await expect(input).toHaveValue(query);
  await expect(empty).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

for (const width of [1280, 375]) {
  test(`設定フォームの遅延読み込み後も開閉とフォーカス復帰ができる (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 812 });
    const settingsRequests: string[] = [];
    page.on("request", (request) => {
      if (
        /\/api\/trpc\/.*(?:notification\.getSettings|profile\.getMine)/.test(
          request.url(),
        )
      ) {
        settingsRequests.push(request.url());
      }
    });
    await login(page);
    expect(settingsRequests).toHaveLength(0);

    for (const name of ["通知設定", "プロフィール設定"]) {
      const trigger = page.getByRole("button", { name, exact: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name, exact: true });
      await expect(dialog).toBeVisible();
      if (name === "通知設定") {
        await expect(dialog.getByRole("checkbox").first()).toBeEnabled();
      } else {
        await expect(dialog.getByLabel("名前", { exact: true })).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
      await trigger.click();
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  });
}

test("DMの新着は相手1人分だけ一覧を更新する", async ({ page }) => {
  await login(page);
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: /E2E Member/ }).first(),
  ).toBeVisible();
  const client = apiClient(page);
  const subset = await client.chat.getFriends.query({ friendId: memberId });
  expect(subset.map(({ friend }) => friend.id)).toEqual([memberId]);
  expect(
    await client.chat.getFriends.query({ friendId: "not-a-contact" }),
  ).toEqual([]);
  let fullRequests = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    const names = url.pathname.split("/").at(-1)?.split(",") ?? [];
    const index = names.indexOf("chat.getFriends");
    if (index < 0) return;
    const raw = JSON.parse(url.searchParams.get("input") ?? "{}") as Record<
      string,
      { json?: { friendId?: string } }
    >;
    if (!raw[String(index)]?.json?.friendId) fullRequests++;
  });
  const content = `scoped-overview-${runId}`;
  const sent = await client.chat.sendMessage.mutate({
    friendId: memberId,
    content,
    clientId: crypto.randomUUID(),
  });
  try {
    await expect(
      page.getByRole("button").filter({ hasText: `あなた: ${content}` }),
    ).toBeVisible();
    expect(fullRequests).toBe(0);
    await client.chat.deleteMessage.mutate({ messageId: sent.id });
    await expect(
      page.getByRole("button").filter({ hasText: `あなた: ${content}` }),
    ).toHaveCount(0);
    expect(fullRequests).toBe(0);
  } finally {
    await prisma.directMessage.deleteMany({ where: { id: sent.id } });
  }
});

test("画像プレビューは縮小して保存し原本と同じ閲覧制限を適用する", async ({
  page,
  browser,
}) => {
  await login(page);
  const original = await sharp({
    create: { width: 1600, height: 1200, channels: 3, background: "#446633" },
  })
    .png()
    .toBuffer();
  const uploaded = await page.request.post("/api/attachments", {
    multipart: {
      file: { name: "preview.png", mimeType: "image/png", buffer: original },
    },
  });
  expect(uploaded.ok()).toBe(true);
  const { attachment } = (await uploaded.json()) as {
    attachment: { id: string };
  };
  const url = `/api/attachments/${attachment.id}`;
  const context = await browser.newContext();
  try {
    const thumbnail = await page.request.get(`${url}?preview=1`);
    expect(thumbnail.headers()["content-type"]).toBe("image/webp");
    expect(thumbnail.headers()["cache-control"]).toContain("no-store");
    expect((await sharp(await thumbnail.body()).metadata()).width).toBe(640);
    expect(await (await page.request.get(url)).body()).toEqual(original);
    const peer = await context.newPage();
    await login(peer, memberEmail);
    expect((await peer.request.get(`${url}?preview=1`)).status()).toBe(404);
    const sent = await apiClient(page).chat.sendMessage.mutate({
      friendId: memberId,
      content: "preview-test",
      clientId: crypto.randomUUID(),
      attachmentIds: [attachment.id],
    });
    try {
      expect((await peer.request.get(`${url}?preview=1`)).status()).toBe(200);
      await page.goto("/");
      await page
        .getByRole("button", { name: /E2E Member/ })
        .first()
        .click();
      const image = page.getByAltText("preview.png", { exact: true });
      await expect(image).toBeVisible();
      await expect(image).toHaveAttribute("src", /preview=1/);
      await expect
        .poll(() =>
          image.evaluate(
            (element) => (element as HTMLImageElement).naturalWidth,
          ),
        )
        .toBe(640);
      // Existing images acquire their preview lazily without changing the original.
      await prisma.messageAttachment.update({
        where: { id: attachment.id },
        data: { thumbnail: null },
      });
      expect((await peer.request.get(`${url}?preview=1`)).status()).toBe(200);
      expect(
        (
          await prisma.messageAttachment.findUniqueOrThrow({
            where: { id: attachment.id },
            select: { thumbnail: true },
          })
        ).thumbnail,
      ).not.toBeNull();
      const block = await prisma.userBlock.create({
        data: { blockerId: ownerId, blockedId: memberId },
      });
      try {
        expect((await peer.request.get(`${url}?preview=1`)).status()).toBe(404);
        expect((await peer.request.get(url)).status()).toBe(404);
      } finally {
        await prisma.userBlock.delete({ where: { id: block.id } });
      }
    } finally {
      await prisma.directMessage.deleteMany({ where: { id: sent.id } });
    }
  } finally {
    await context.close();
    await prisma.messageAttachment.deleteMany({ where: { id: attachment.id } });
  }
});

test.beforeAll(async () => {
  const passwordHash = await bcrypt.hash(password, 4);
  const [owner, member] = await Promise.all([
    prisma.user.create({
      data: {
        email: ownerEmail,
        emailVerified: new Date(),
        name: "E2E Owner",
        passwordHash,
        userId: `e2e_owner_${userIdRunId}`,
      },
    }),
    prisma.user.create({
      data: {
        email: memberEmail,
        emailVerified: new Date(),
        name: "E2E Member",
        passwordHash,
        userId: `e2e_member_${userIdRunId}`,
      },
    }),
  ]);
  ownerId = owner.id;
  memberId = member.id;

  const server = await prisma.chatServer.create({
    data: {
      createdById: ownerId,
      name: serverName,
      channels: { create: { name: "general" } },
      members: {
        create: [
          { role: "OWNER", userId: ownerId },
          { role: "MEMBER", userId: memberId },
        ],
      },
    },
    include: { channels: true },
  });
  serverId = server.id;
  channelId = server.channels[0]?.id ?? "";

  await prisma.friendship.createMany({
    data: [
      { friendId: memberId, userId: ownerId },
      { friendId: ownerId, userId: memberId },
    ],
  });

  await prisma.serverMessage.createMany({
    data: Array.from({ length: 36 }, (_, index) => ({
      channelId,
      content: `履歴メッセージ ${index + 1}`,
      createdAt: new Date(Date.now() - (36 - index) * 1_000),
      senderId: memberId,
      serverId,
    })),
  });
  await prisma.serverChannelRead.create({
    data: { channelId, readAt: new Date(), userId: ownerId },
  });
  const group = await prisma.groupConversation.create({
    data: {
      createdById: ownerId,
      name: `audit-group-${runId}`,
      members: {
        create: [{ userId: ownerId, role: "OWNER" }, { userId: memberId }],
      },
    },
  });
  groupId = group.id;
  await prisma.groupMessage.createMany({
    data: Array.from({ length: 105 }, (_, index) => ({
      groupId,
      senderId: memberId,
      content: `group-history-${index + 1}`,
      createdAt: new Date(Date.now() - (105 - index) * 1000),
    })),
  });
});

test.beforeEach(async () => {
  // The synthetic accounts are shared across cases. Reset only their SSE
  // request buckets so this case's reconnects cannot inherit earlier traffic.
  await prisma.rateLimitBucket.deleteMany({
    where: {
      key: {
        in: [ownerId, memberId].map((id) =>
          createRateLimitKey("chat:sse:user", id),
        ),
      },
    },
  });
});

test.afterAll(async () => {
  if (chatEventIds.length > 0) {
    await prisma.chatEvent.deleteMany({ where: { id: { in: chatEventIds } } });
  }
  if (serverId) {
    await prisma.chatServer.deleteMany({ where: { id: serverId } });
  }
  if (groupId)
    await prisma.groupConversation.deleteMany({ where: { id: groupId } });
  await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
  await prisma.$disconnect();
});

for (const kind of ["direct", "server"] as const) {
  for (const width of [375, 768, 1440]) {
    test(`${kind}の添付メニューを入力欄の左からキーボードで操作できる (${width}px)`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await openAttachmentConversation(page, kind);
      const trigger = page.getByRole("button", {
        name: "添付を追加",
        exact: true,
      });
      const input = page.locator("textarea[data-chat-input]");
      await expect(trigger).toBeVisible();
      await expect(page.getByLabel("HTTPS URL", { exact: true })).toHaveCount(
        0,
      );
      await expect(
        page.getByRole("list", { name: "選択済みの添付" }),
      ).toHaveCount(0);
      await expect(page.getByText("添付", { exact: true })).toHaveCount(0);
      const triggerBox = await trigger.boundingBox();
      const inputBox = await input.boundingBox();
      expect(triggerBox).not.toBeNull();
      expect(inputBox).not.toBeNull();
      expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(
        inputBox!.x,
      );

      await trigger.focus();
      await trigger.press("Enter");
      const upload = page.getByRole("menuitem", {
        name: "ファイルをアップロード",
        exact: true,
      });
      const url = page.getByRole("menuitem", {
        name: "URLカードを追加",
        exact: true,
      });
      await expect(upload).toBeFocused();
      await upload.press("ArrowDown");
      await expect(url).toBeFocused();
      const menuBox = await page.getByRole("menu").boundingBox();
      expect(menuBox).not.toBeNull();
      expect(menuBox!.x).toBeGreaterThanOrEqual(0);
      expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(width);
      if (width === 375 || width === 1440) {
        await page.screenshot({
          path: testInfo.outputPath(`attachment-menu-${kind}-${width}.png`),
        });
      }
      await url.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await trigger.press("Space");
      await expect(upload).toBeFocused();
      await upload.press("ArrowDown");
      await url.press("Enter");
      await expect(page.getByLabel("HTTPS URL", { exact: true })).toBeFocused();
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await page.getByLabel("HTTPS URL", { exact: true }).press("Escape");
      await expect(page.getByLabel("HTTPS URL", { exact: true })).toHaveCount(
        0,
      );
      await expect(trigger).toBeFocused();
      await input.fill("変換中の下書き");
      await input.dispatchEvent("compositionstart", { data: "" });
      await input.dispatchEvent("keydown", {
        key: "Enter",
        code: "Enter",
        isComposing: true,
        keyCode: 229,
      });
      await expect(input).toHaveValue("変換中の下書き");
      await input.dispatchEvent("compositionend", { data: "変換中の下書き" });
      await input.press("Shift+Enter");
      await expect(input).toHaveValue("変換中の下書き\n");
      await input.fill("");
    });
  }

  test(`${kind}の＋から画像とPDFを選択し削除後に添付だけを送信できる`, async ({
    page,
  }, testInfo) => {
    const prefix = `${kind}-picker-files-${runId}`;
    const imageName = `${prefix}.png`;
    const pdfName = `${prefix}.pdf`;
    const image = await sharp({
      create: { width: 48, height: 48, channels: 3, background: "#446633" },
    })
      .png()
      .toBuffer();
    try {
      await openAttachmentConversation(page, kind);
      const fileInput = page.getByLabel("ファイルを追加", { exact: true });
      await expect(fileInput).toHaveAttribute("multiple", "");
      await expect(fileInput).toHaveAttribute(
        "accept",
        "image/png,image/jpeg,image/gif,image/webp,application/pdf",
      );
      await chooseAttachmentFiles(page, [
        { name: imageName, mimeType: "image/png", buffer: image },
        {
          name: pdfName,
          mimeType: "application/pdf",
          buffer: Buffer.from("%PDF-1.7\n%%EOF"),
        },
      ]);
      const selected = page.getByRole("list", { name: "選択済みの添付" });
      await expect(selected.getByRole("listitem")).toHaveCount(2, {
        timeout: 15_000,
      });
      for (const width of [375, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(selected).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(
            `attachments-selected-${kind}-${width}.png`,
          ),
        });
      }
      await selected
        .getByRole("button", { name: `${imageName}を削除` })
        .click();
      await expect(selected.getByRole("listitem")).toHaveCount(1);
      await expect(selected.getByText(imageName, { exact: true })).toHaveCount(
        0,
      );
      const input = page.locator("textarea[data-chat-input]");
      await expect(input).toHaveValue("");
      const send = page.getByRole("button", { name: "送信", exact: true });
      await expect(send).toBeEnabled();
      await send.click();
      await expect(selected).toHaveCount(0);
      await expect
        .poll(async () => {
          const attached = await prisma.messageAttachment.findFirst({
            where: { uploaderId: ownerId, fileName: pdfName },
          });
          const messageId =
            kind === "direct"
              ? attached?.directMessageId
              : attached?.serverMessageId;
          if (!messageId) return null;
          const message =
            kind === "direct"
              ? await prisma.directMessage.findUnique({
                  where: { id: messageId },
                })
              : await prisma.serverMessage.findUnique({
                  where: { id: messageId },
                });
          return message?.content;
        })
        .toBe("添付ファイル");
      await expect(
        page
          .locator("article")
          .getByRole("link", { name: pdfName, exact: true }),
      ).toBeVisible();
      const removed = await prisma.messageAttachment.findFirstOrThrow({
        where: { uploaderId: ownerId, fileName: imageName },
      });
      expect(removed.directMessageId).toBeNull();
      expect(removed.serverMessageId).toBeNull();
      await expect(send).toBeDisabled();
    } finally {
      await cleanPickerAttachments(prefix);
    }
  });

  test(`${kind}の添付はアップロード中の追加を防ぎ失敗から復帰し4件上限を守る`, async ({
    page,
  }) => {
    const prefix = `${kind}-picker-limit-${runId}`;
    const files = Array.from({ length: 5 }, (_, index) => ({
      name: `${prefix}-${index}.pdf`,
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.7\n%%EOF"),
    }));
    let release!: () => void;
    let requestStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let uploads = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/attachments") uploads++;
    });
    try {
      await openAttachmentConversation(page, kind);
      await page.route(
        "**/api/attachments",
        async (route) => {
          requestStarted();
          await gate;
          await route.fulfill({
            status: 400,
            contentType: "application/json",
            body: JSON.stringify({ message: "添付の保存に失敗しました" }),
          });
        },
        { times: 1 },
      );
      await chooseAttachmentFiles(page, files.slice(0, 1));
      await started;
      const trigger = page.getByRole("button", {
        name: "添付を追加",
        exact: true,
      });
      await expect(trigger).toBeDisabled();
      const draftInput = page.locator("textarea[data-chat-input]");
      await draftInput.fill("添付を待つ下書き");
      await expect(
        page.getByRole("button", { name: "送信", exact: true }),
      ).toBeDisabled();
      await draftInput.press("Enter");
      await expect(draftInput).toHaveValue("添付を待つ下書き");
      await expect(
        page.getByLabel("ファイルを追加", { exact: true }),
      ).toBeDisabled();
      await expect(
        page.getByRole("status").filter({ hasText: "アップロード中" }),
      ).toBeVisible();
      release();
      await expect(
        page.getByRole("alert").filter({ hasText: "添付の保存に失敗しました" }),
      ).toBeVisible();
      await expect(trigger).toBeEnabled();
      const selected = page.getByRole("list", { name: "選択済みの添付" });
      await expect(selected).toHaveCount(0);
      expect(uploads).toBe(1);

      await chooseAttachmentFiles(page, files);
      await expect(
        page.getByRole("alert").filter({ hasText: "添付は最大4件です" }),
      ).toBeVisible();
      expect(uploads).toBe(1);
      await expect(selected).toHaveCount(0);
      await chooseAttachmentFiles(page, files.slice(0, 4));
      await expect(selected.getByRole("listitem")).toHaveCount(4, {
        timeout: 15_000,
      });
      expect(uploads).toBe(5);
      await expect(trigger).toBeDisabled();
      await expect(
        page.getByLabel("ファイルを追加", { exact: true }),
      ).toBeDisabled();
      await selected
        .getByRole("button", { name: `${files[0]!.name}を削除` })
        .click();
      await expect(selected.getByRole("listitem")).toHaveCount(3);
      await expect(trigger).toBeEnabled();
    } finally {
      release();
      await page.unroute("**/api/attachments");
      await cleanPickerAttachments(prefix);
    }
  });

  test(`${kind}の＋からHTTPSのURLカードを追加して送信できる`, async ({
    page,
  }) => {
    const prefix = `${kind}-picker-url-${runId}`;
    const host = `${prefix}.example.com`;
    const url = `https://${host}/path?q=1#section`;
    try {
      await openAttachmentConversation(page, kind);
      await page
        .getByRole("button", { name: "添付を追加", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "URLカードを追加", exact: true })
        .click();
      const input = page.getByLabel("HTTPS URL", { exact: true });
      await expect(input).toBeFocused();
      await input.fill(`http://${host}/`);
      await input.press("Enter");
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await expect(
        page
          .getByRole("alert")
          .filter({ hasText: "HTTPS URLを入力してください" }),
      ).toBeVisible();
      await input.fill(url);
      await input.press("Enter");
      const selected = page.getByRole("list", { name: "選択済みの添付" });
      await expect(selected.getByRole("listitem")).toHaveCount(1);
      await expect(selected.getByText(host, { exact: true })).toBeVisible();
      await expect(input).toHaveCount(0);
      await expect(page.locator("textarea[data-chat-input]")).toBeFocused();
      await page.getByRole("button", { name: "送信", exact: true }).click();
      await expect(selected).toHaveCount(0);
      await expect
        .poll(async () => {
          const attached = await prisma.messageAttachment.findFirst({
            where: { uploaderId: ownerId, fileName: host },
          });
          return Boolean(
            attached?.externalUrl === url &&
            (kind === "direct"
              ? attached.directMessageId
              : attached.serverMessageId),
          );
        })
        .toBe(true);
      await expect(
        page.locator("article").getByRole("link", { name: host, exact: true }),
      ).toBeVisible();
    } finally {
      await cleanPickerAttachments(prefix);
    }
  });
}

test("閲覧専用メンバーは入力欄の＋から添付を追加できない", async ({ page }) => {
  await login(page, memberEmail);
  try {
    await prisma.serverMember.update({
      where: { serverId_userId: { serverId, userId: memberId } },
      data: { role: "READ_ONLY" },
    });
    await page.reload();
    await expect(page.locator("textarea[data-chat-input]")).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "添付を追加", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByLabel("ファイルを追加", { exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "送信", exact: true }),
    ).toBeDisabled();
    await expect(page.getByLabel("HTTPS URL", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await prisma.serverMember.update({
      where: { serverId_userId: { serverId, userId: memberId } },
      data: { role: "MEMBER" },
    });
  }
});

test("DMとサーバーは最新25件だけ表示し上スクロールで履歴を追加する", async ({
  page,
}) => {
  await login(page);
  const viewport = page.locator("[data-chat-viewport]");
  await expect(viewport.locator("article")).toHaveCount(25);
  await expect(
    viewport.getByText("履歴メッセージ 1", { exact: true }),
  ).toHaveCount(0);
  await viewport.focus();
  await viewport.press("Control+Home");
  await expect(viewport.locator("article")).toHaveCount(36);
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);

  const ids = Array.from({ length: 61 }, (_, i) => `history-dm-${runId}-${i}`);
  await prisma.directMessage.createMany({
    data: ids.map((id, i) => ({
      id,
      senderId: memberId,
      receiverId: ownerId,
      content: `paging-dm-${i + 1}`,
      createdAt: new Date(Date.now() - (61 - i) * 1000),
      readAt: new Date(),
    })),
  });
  try {
    await page.goto("/");
    await expect(viewport.locator("article")).toHaveCount(25);
    await expect(viewport.locator("article").first()).toContainText(
      "paging-dm-37",
    );
    // A narrow viewport exercises the same history behavior on mobile.
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("button", { name: /E2E Member.*paging-dm-61/ })
      .click();
    await expect(viewport).toBeVisible();
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(viewport.locator("article")).toHaveCount(50);
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await viewport.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(viewport.locator("article")).toHaveCount(61);
    await expect(viewport.locator("article").first()).toContainText(
      "paging-dm-1",
    );
    const client = apiClient(page);
    const first = await client.chat.getConversation.query({
      friendId: memberId,
    });
    const second = await client.chat.getConversation.query({
      friendId: memberId,
      cursor: first.nextCursor,
    });
    expect(first.messages).toHaveLength(25);
    expect(second.messages).toHaveLength(25);
    expect(
      new Set([...first.messages, ...second.messages].map(({ id }) => id)).size,
    ).toBe(50);
  } finally {
    await prisma.directMessage.deleteMany({ where: { id: { in: ids } } });
  }
});

test("送信待ちのメッセージを灰色で即時表示する", async ({ page }) => {
  await login(page);
  await page.route("**/api/trpc/**server.sendMessage**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await route.continue();
  });

  const content = `optimistic-${runId}`;
  const input = page.locator("textarea[data-chat-input]");
  await input.fill(content);
  await input.press("Enter");

  const pendingMessage = page
    .locator('article[aria-live="polite"]')
    .filter({ hasText: content });
  await expect(pendingMessage).toHaveClass(/text-connect-neutral/);
  await expect(pendingMessage.getByText("送信中", { exact: true })).toHaveCount(
    1,
  );
  await expect(pendingMessage).toHaveCount(0, { timeout: 10_000 });
  await expect(pendingMessage.getByText("送信中", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.locator("article").filter({ hasText: content }),
  ).toHaveCount(1);

  const followupContent = `optimistic-followup-${runId}`;
  await input.fill(followupContent);
  await input.press("Enter");

  const followupMessage = page
    .locator('article[aria-live="polite"]')
    .filter({ hasText: followupContent });
  await expect(followupMessage).toHaveClass(/text-connect-neutral/);
  await expect(
    followupMessage.getByText("送信中", { exact: true }),
  ).toHaveCount(1);
  await expect(followupMessage.locator("time")).toHaveCount(0);
  await expect(
    followupMessage.getByRole("button", { name: /プロフィールを開く/ }),
  ).toHaveCount(0);
  await expect(
    followupMessage.getByText("E2E Owner", { exact: true }),
  ).toHaveCount(0);
  await expect(followupMessage).toHaveCount(0, { timeout: 10_000 });
  await expect(
    followupMessage.getByText("送信中", { exact: true }),
  ).toHaveCount(0);
});

test("スクロール中の新着件数と未読線を表示する", async ({ page }) => {
  // Keep compact, grouped messages far enough from the bottom for this test.
  await page.setViewportSize({ width: 1280, height: 540 });
  await login(page);
  const viewport = page.locator("[data-chat-viewport]");
  // Composer readiness does not imply the conversation query has finished.
  await expect(
    viewport.getByText("履歴メッセージ 36", { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(() =>
      viewport.evaluate(
        ({ scrollHeight, clientHeight }) => scrollHeight - clientHeight,
      ),
    )
    .toBeGreaterThan(48);
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await page.waitForTimeout(700);

  const content = `new-message-${runId}`;
  const newMessage = await prisma.serverMessage.create({
    data: { channelId, content, senderId: memberId, serverId },
  });
  const event = await prisma.chatEvent.create({
    data: {
      audienceIds: [],
      kind: "server",
      serverId,
      payload: {
        change: "created",
        channelId,
        kind: "server",
        messageId: newMessage.id,
        senderId: memberId,
        serverId,
      },
    },
  });
  chatEventIds.push(event.id);

  const newMessageButton = page.getByRole("button", {
    name: "新しいメッセージ 1件",
  });
  await expect(newMessageButton).toBeVisible({ timeout: 10_000 });
  await expect(
    page.getByRole("separator", { name: "ここから新しいメッセージ" }),
  ).toHaveCount(1);
  await expect(page.getByText(content)).toBeVisible();

  await newMessageButton.click();
  await expect(newMessageButton).toHaveCount(0, { timeout: 10_000 });
});

test("既読更新に失敗しても同じメッセージを再試行する", async ({ page }) => {
  const retryMessage = await prisma.serverMessage.create({
    data: {
      channelId,
      content: `read-retry-${runId}`,
      senderId: memberId,
      serverId,
    },
  });
  let attempts = 0;

  await page.route("**/api/trpc/**server.markChannelRead**", async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await login(page);
  await expect.poll(() => attempts).toBeGreaterThanOrEqual(1);

  const viewport = page.locator("[data-chat-viewport]");
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await page.waitForTimeout(100);
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });

  await expect.poll(() => attempts).toBeGreaterThanOrEqual(2);
  await expect
    .poll(async () => {
      const read = await prisma.serverChannelRead.findUnique({
        where: { channelId_userId: { channelId, userId: ownerId } },
      });
      return Boolean(read && read.readAt >= retryMessage.createdAt);
    })
    .toBe(true);
});

for (const switchGroup of [false, true]) {
  test(
    switchGroup
      ? "再取得中に会話を切り替えると待機中のグループ履歴を破棄する"
      : "グループ履歴の再取得中に上端へ移動しても過去の25件を一度だけ読み込む",
    async ({ page }) => {
      const other = switchGroup
        ? await prisma.groupConversation.create({
            data: {
              name: `history-switch-${runId}`,
              createdById: ownerId,
              members: { create: { userId: ownerId, role: "OWNER" } },
              messages: {
                create: { senderId: ownerId, content: "other group message" },
              },
            },
          })
        : undefined;
      const emoji = other ? "❤️" : "👍";
      const refresh = "**/api/trpc/**group.getConversation**";
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await login(page);
        const dialog = await openGroup(page);
        const source = dialog
          .locator("aside")
          .getByRole("button")
          .filter({ hasText: `audit-group-${runId}` });
        if (other) await source.click();
        const viewport = dialog.locator("[data-group-chat-viewport]");
        const articles = viewport.locator("article");
        await expect(articles.last()).toContainText("group-history-105");
        await expect(articles).toHaveCount(25);
        await expect
          .poll(() => viewport.evaluate((el) => el.scrollTop))
          .toBeGreaterThan(0);

        const cursorRequests: string[] = [];
        page.on("request", (request) => {
          const url = new URL(request.url());
          if (!url.pathname.includes("group.getConversation")) return;
          const inputs = JSON.parse(
            url.searchParams.get("input") ?? "{}",
          ) as Record<string, { json?: { groupId?: string; cursor?: string } }>;
          for (const { json } of Object.values(inputs)) {
            if (json?.groupId && json.cursor) cursorRequests.push(json.cursor);
          }
        });
        let received!: () => void;
        const started = new Promise<void>((resolve) => {
          received = resolve;
        });
        await page.route(
          refresh,
          async (route) => {
            const response = await route.fetch();
            received();
            await gate;
            await route.fulfill({ response });
          },
          { times: 1 },
        );

        await articles
          .last()
          .getByRole("button", { name: `${emoji}でリアクション` })
          .click();
        await started;
        await viewport.focus();
        await viewport.evaluate(
          (el) =>
            new Promise<void>((resolve) => {
              el.addEventListener("scroll", () => resolve(), { once: true });
              el.scrollTop = 0;
            }),
        );
        const firstBefore = articles.filter({ hasText: "group-history-81" });
        const previousTop = await firstBefore.evaluate(
          (el) => el.getBoundingClientRect().top,
        );
        await viewport.press("ArrowUp");
        await viewport.press("PageUp");

        if (other) {
          await dialog
            .locator("aside")
            .getByRole("button")
            .filter({ hasText: other.name! })
            .click();
          await expect(articles.last()).toContainText("other group message");
        }
        release();
        if (other) await source.click();
        await expect(
          articles
            .last()
            .getByRole("button", { name: `${emoji} 1`, exact: true }),
        ).toBeVisible();
        if (other) {
          await expect(articles).toHaveCount(25);
          expect(cursorRequests).toHaveLength(0);
        } else {
          await expect(articles).toHaveCount(50);
          await expect(articles.first()).toContainText("group-history-56");
          await expect
            .poll(async () =>
              Math.abs(
                (await firstBefore.evaluate(
                  (el) => el.getBoundingClientRect().top,
                )) - previousTop,
              ),
            )
            .toBeLessThan(2);
          expect(cursorRequests).toHaveLength(1);
        }
      } finally {
        release();
        await page.unroute(refresh);
        await prisma.groupMessageReaction.deleteMany({
          where: {
            userId: ownerId,
            emoji,
            message: { groupId, content: "group-history-105" },
          },
        });
        if (other)
          await prisma.groupConversation.delete({ where: { id: other.id } });
      }
    },
  );
}

test("グループDMの過去ログと相手の新着が時系列で表示される", async ({
  page,
}) => {
  await login(page);
  await page.goto("/");
  await page
    .getByRole("button", { name: "グループDMを開く", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "グループDM", exact: true });
  await expect(
    dialog.locator("article").getByText("group-history-105", { exact: true }),
  ).toHaveCount(1);
  const viewport = dialog.locator("[data-group-chat-viewport]");
  await expect(dialog.locator("article")).toHaveCount(25);
  // Keeping focus in the composer must not prevent intentional history scrolling.
  await dialog.getByPlaceholder("グループへメッセージ").focus();
  for (const count of [50, 75, 100, 105]) {
    const anchor = await viewport.evaluate((element) => {
      element.scrollTop = 0;
      const first = element.querySelector("article")!;
      return {
        text: first.textContent,
        top: first.getBoundingClientRect().top,
      };
    });
    await expect(dialog.locator("article")).toHaveCount(count);
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        viewport.evaluate((element, anchor) => {
          const previousFirst = [...element.querySelectorAll("article")].find(
            (article) => article.textContent === anchor.text,
          )!;
          return Math.abs(
            previousFirst.getBoundingClientRect().top - anchor.top,
          );
        }, anchor),
      )
      .toBeLessThan(2);
  }
  await expect(dialog.locator("article").first()).toContainText(
    "group-history-1",
  );
  await expect(dialog.locator("article").last()).toContainText(
    "group-history-105",
  );
  let historyRequests = 0;
  page.on("request", (request) => {
    if (request.url().includes("group.getConversation")) historyRequests++;
  });
  await viewport.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const content = `group-incoming-${runId}`;
  const incoming = await prisma.groupMessage.create({
    data: { groupId, senderId: memberId, content },
  });
  const event = await prisma.chatEvent.create({
    data: {
      kind: "group",
      audienceIds: [ownerId, memberId],
      payload: {
        kind: "group",
        groupId,
        userIds: [ownerId, memberId],
        messageId: incoming.id,
        change: "created",
      },
    },
  });
  chatEventIds.push(event.id);
  await expect(
    dialog.locator("article").getByText(content, { exact: true }),
  ).toBeVisible({
    timeout: 10000,
  });
  await expect(dialog.locator("article").last()).toContainText(content);
  await apiClient(page).group.toggleReaction.mutate({
    groupId,
    messageId: incoming.id,
    emoji: "👍",
  });
  await expect(
    dialog
      .locator("article")
      .last()
      .getByRole("button", { name: "👍 1", exact: true }),
  ).toHaveCount(1);
  expect(historyRequests).toBe(0);
});

test("グループ履歴の次ページが一時失敗しても同じ位置から再試行できる", async ({
  page,
}) => {
  await login(page);
  const dialog = await openGroup(page);
  const viewport = dialog.locator("[data-group-chat-viewport]");
  const articles = viewport.locator("article");
  const older = dialog.getByRole("button", {
    name: "過去のメッセージ",
    exact: true,
  });
  await expect(articles).toHaveCount(25);
  await older.click();
  await expect(articles).toHaveCount(50);
  const savedRows = await articles.allTextContents();
  let unavailable = false;
  let failNextPage = true;
  const failedCursors: string[] = [];
  const retryCursors: string[] = [];
  await page.route("**/api/trpc/**group.getConversation**", async (route) => {
    const url = new URL(route.request().url());
    const ops = url.pathname.split("/").at(-1)!.split(",");
    const input = JSON.parse(url.searchParams.get("input")!) as Record<
      string,
      { json: { cursor?: string } }
    >;
    const cursor = input[ops.indexOf("group.getConversation")]?.json.cursor;
    if (!cursor) return route.continue();
    if (unavailable) {
      return route.fulfill({
        status: 404,
        json: {
          error: {
            json: {
              message: "Group unavailable",
              code: -32004,
              data: { code: "NOT_FOUND", httpStatus: 404 },
            },
          },
        },
      });
    }
    if (failNextPage) {
      failedCursors.push(cursor);
      return route.abort("connectionreset");
    }
    retryCursors.push(cursor);
    return route.continue();
  });
  const anchor = await viewport.evaluate((el) => {
    el.scrollTop = 0;
    return el.querySelector("article")!.getBoundingClientRect().top;
  });
  await older.press("Enter");
  const retry = dialog.getByRole("button", {
    name: "読み込めませんでした。再試行",
  });
  // The normal query policy retries transport errors before offering manual retry.
  await expect(retry).toBeVisible({ timeout: 15000 });
  await expect(articles).toHaveText(savedRows);
  const firstRow = articles.filter({ hasText: savedRows[0]! });
  const anchorOffset = async () =>
    Math.abs(
      (await firstRow.evaluate((el) => el.getBoundingClientRect().top)) -
        anchor,
    );
  expect(await anchorOffset()).toBeLessThan(2);
  expect(failedCursors.length).toBeGreaterThan(0);
  expect(new Set(failedCursors).size).toBe(1);

  failNextPage = false;
  await retry.press("Enter");
  await expect(articles).toHaveCount(75);
  expect((await articles.allTextContents()).slice(-50)).toEqual(savedRows);
  await expect.poll(anchorOffset).toBeLessThan(2);
  expect(retryCursors).toEqual([failedCursors[0]]);
  await expect(retry).toHaveCount(0);

  // An unavailable conversation must not keep displaying cached message text.
  unavailable = true;
  await older.click();
  await expect(articles).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await expect(older).toHaveCount(0);
});

test("SSE接続を60秒以上維持し、会話の定期再取得なしでチャンネル変更を取得する", async ({
  page,
}) => {
  test.setTimeout(100000);
  let connections = 0;
  let conversations = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/chat/events") connections += 1;
    if (url.pathname.includes("server.getConversation")) conversations += 1;
  });
  await login(page);
  await expect.poll(() => connections).toBe(1);
  await expect(
    page.getByText("履歴メッセージ 36", { exact: true }),
  ).toBeVisible();
  await page.waitForTimeout(1000);
  const initialConversations = conversations;
  const channel = await apiClient(page).server.createChannel.mutate({
    serverId,
    name: `audit-${runId}`,
  });
  try {
    await expect(
      page.getByRole("button", { name: channel.name, exact: true }),
    ).toBeVisible({ timeout: 5000 });
    const renamed = "renamed-" + runId;
    await apiClient(page).server.updateChannel.mutate({
      serverId,
      channelId: channel.id,
      name: renamed,
    });
    await expect(
      page.getByRole("button", { name: renamed, exact: true }),
    ).toBeVisible();
    await apiClient(page).server.deleteChannel.mutate({
      serverId,
      channelId: channel.id,
    });
    await expect(
      page.getByRole("button", { name: renamed, exact: true }),
    ).toHaveCount(0);
    await page.waitForTimeout(65000);
    expect(connections).toBe(1);
    expect(conversations).toBe(initialConversations);
  } finally {
    await prisma.serverChannel.deleteMany({ where: { id: channel.id } });
  }
});

test("下書きはアカウントを切り替えても他のユーザーへ表示しない", async ({
  page,
}) => {
  await login(page);
  await page.evaluate(
    ({ channelId, groupId, memberId }) => {
      localStorage.setItem(
        `connect:draft:direct:${memberId}`,
        "legacy direct secret",
      );
      localStorage.setItem(
        `connect:draft:server:${channelId}`,
        "legacy server secret",
      );
      localStorage.setItem(
        `connect:draft:group:${groupId}`,
        "legacy group secret",
      );
    },
    { channelId, groupId, memberId },
  );
  await page.reload();
  const serverInput = page.locator("textarea[data-chat-input]");
  await expect(serverInput).toHaveValue("");
  await serverInput.fill("owner server draft");
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `connect:draft:${ownerId}:server:${channelId}`,
      ),
    )
    .toBe("owner server draft");
  let dialog = await openGroup(page);
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toHaveValue("");
  await dialog
    .getByPlaceholder("グループへメッセージ")
    .fill("owner group draft");
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `connect:draft:${ownerId}:group:${groupId}`,
      ),
    )
    .toBe("owner group draft");

  await page.goto("/");
  await expect(serverInput).toHaveValue("");
  await serverInput.fill("owner direct draft");
  await expect
    .poll(() =>
      page.evaluate(
        (key) => localStorage.getItem(key),
        `connect:draft:${ownerId}:direct:${memberId}`,
      ),
    )
    .toBe("owner direct draft");

  await page.goto("about:blank");
  await page.context().clearCookies();
  await login(page, memberEmail);
  await expect(serverInput).toHaveValue("");
  dialog = await openGroup(page);
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toHaveValue("");
  await page.goto("/");
  await expect(serverInput).toHaveValue("");

  await page.goto("about:blank");
  await page.context().clearCookies();
  await login(page);
  await expect(serverInput).toHaveValue("owner server draft");
  dialog = await openGroup(page);
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toHaveValue(
    "owner group draft",
  );
  await page.goto("/");
  await expect(serverInput).toHaveValue("owner direct draft");
});

test("グループの返信引用にも双方向のブロックを適用する", async ({ page }) => {
  await login(page);
  const client = apiClient(page);
  const original = await prisma.groupMessage.create({
    data: { groupId, senderId: memberId, content: "blocked quote" },
  });
  const reply = await prisma.groupMessage.create({
    data: {
      groupId,
      senderId: ownerId,
      content: "visible reply",
      replyToId: original.id,
    },
  });
  const hiddenPreview = await prisma.groupMessage.create({
    data: {
      groupId,
      senderId: memberId,
      content: "blocked preview",
      createdAt: new Date(Date.now() + 1000),
    },
  });
  for (const [blockerId, blockedId] of [
    [ownerId, memberId],
    [memberId, ownerId],
  ] as const) {
    const block = await prisma.userBlock.create({
      data: { blockerId, blockedId },
    });
    try {
      const conversation = await client.group.getConversation.query({
        groupId,
      });
      expect(
        conversation.messages.find(({ id }) => id === original.id),
      ).toBeUndefined();
      expect(
        conversation.messages.find(({ id }) => id === reply.id)?.replyTo,
      ).toBeNull();
      expect(
        await client.group.getMessage.query({
          groupId,
          messageId: original.id,
        }),
      ).toBeNull();
      expect(
        (await client.group.getMessage.query({ groupId, messageId: reply.id }))
          ?.replyTo,
      ).toBeNull();
      const overview = await client.group.list.query();
      expect(
        overview.groups.find(({ id }) => id === groupId)?.lastMessage?.id,
      ).toBe(reply.id);
    } finally {
      await prisma.userBlock.delete({ where: { id: block.id } });
    }
  }
  const conversation = await client.group.getConversation.query({ groupId });
  expect(
    conversation.messages.find(({ id }) => id === reply.id)?.replyTo?.content,
  ).toBe("blocked quote");
  const overview = await client.group.list.query();
  expect(
    overview.groups.find(({ id }) => id === groupId)?.lastMessage?.id,
  ).toBe(hiddenPreview.id);
});

test("グループ送信の応答が失われても再送で重複しない", async ({ page }) => {
  await login(page);
  const dialog = await openGroup(page);
  const requests: string[] = [];
  await page.route("**/api/trpc/**group.sendMessage**", async (route) => {
    requests.push(route.request().postData() ?? "");
    if (requests.length === 1) {
      await route.fetch();
      await route.abort("failed");
    } else {
      await route.continue();
    }
  });
  const content = `retry-group-${runId}`;
  const input = dialog.getByPlaceholder("グループへメッセージ");
  await input.fill(content);
  await dialog.getByRole("button", { name: "送信", exact: true }).click();
  await expect(dialog.getByRole("status", { name: "操作結果" })).toBeVisible();
  await expect(input).toHaveValue(content);
  await dialog.getByRole("button", { name: "送信", exact: true }).click();
  await expect(input).toHaveValue("");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
  expect(await prisma.groupMessage.count({ where: { groupId, content } })).toBe(
    1,
  );
});

test("グループのリアクションを別の参加者へSSEで反映する", async ({
  page,
  browser,
}) => {
  await login(page);
  const dialog = await openGroup(page);
  const target = await prisma.groupMessage.create({
    data: { groupId, senderId: memberId, content: `reaction-target-${runId}` },
  });
  // Refresh once to load the fixture; later updates must arrive through SSE.
  await page.reload();
  await openGroup(page);
  const article = dialog.locator("article").filter({ hasText: target.content });
  await expect(article).toBeVisible();
  const context = await browser.newContext();
  try {
    const peer = await context.newPage();
    await login(peer, memberEmail);
    const client = apiClient(peer);
    await client.group.toggleReaction.mutate({
      groupId,
      messageId: target.id,
      emoji: "👍",
    });
    await expect(
      article.getByRole("button", { name: "👍 1", exact: true }),
    ).toBeVisible();
    await client.group.toggleReaction.mutate({
      groupId,
      messageId: target.id,
      emoji: "👍",
    });
    await expect(
      article.getByRole("button", { name: "👍 1", exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("全チャットの再送で添付の変更と4件上限の迂回を拒否する", async ({
  page,
}) => {
  await login(page);
  const client = apiClient(page);
  const senders = [
    (input: { clientId: string; content: string; attachmentIds: string[] }) =>
      client.chat.sendMessage.mutate({ ...input, friendId: memberId }),
    (input: { clientId: string; content: string; attachmentIds: string[] }) =>
      client.server.sendMessage.mutate({ ...input, serverId, channelId }),
    (input: { clientId: string; content: string; attachmentIds: string[] }) =>
      client.group.sendMessage.mutate({ ...input, groupId }),
  ];
  for (const send of senders) {
    const attachments = await Promise.all(
      Array.from({ length: 5 }, () =>
        prisma.messageAttachment.create({
          data: {
            uploaderId: ownerId,
            kind: "LINK",
            externalUrl: "https://example.com/",
            fileName: "example.com",
            mimeType: "text/uri-list",
            size: 0,
            expiresAt: new Date(Date.now() + 3600000),
          },
        }),
      ),
    );
    const ids = attachments.map(({ id }) => id);
    const input = {
      clientId: crypto.randomUUID(),
      content: "attachment replay",
      attachmentIds: ids.slice(0, 4),
    };
    const message = await send(input);
    const eventWhere = {
      OR: [{ audienceIds: { has: ownerId } }, { serverId }],
    };
    const firstEventCount = await prisma.chatEvent.count({ where: eventWhere });
    expect(
      (
        await send({
          ...input,
          attachmentIds: [...input.attachmentIds].reverse(),
        })
      ).id,
    ).toBe(message.id);
    expect(await prisma.chatEvent.count({ where: eventWhere })).toBe(
      firstEventCount,
    );
    for (const changed of [[], ids.slice(0, 1), ids.slice(1), ids.slice(4)]) {
      await expect(
        send({ ...input, attachmentIds: changed }),
      ).rejects.toMatchObject({ data: { code: "CONFLICT" } });
    }
    const stored = await prisma.messageAttachment.findMany({
      where: { id: { in: ids } },
    });
    expect(
      stored.filter(
        (item) =>
          item.directMessageId === message.id ||
          item.serverMessageId === message.id ||
          item.groupMessageId === message.id,
      ),
    ).toHaveLength(4);
    const empty = {
      ...input,
      clientId: crypto.randomUUID(),
      attachmentIds: [],
    };
    await send(empty);
    await expect(
      send({ ...empty, attachmentIds: ids.slice(4) }),
    ).rejects.toMatchObject({ data: { code: "CONFLICT" } });
  }
});

for (const kind of ["direct", "server"] as const) {
  test(`${kind}の送信応答が失われても再送で投稿と新着イベントを重複させない`, async ({
    page,
  }) => {
    await login(page);
    if (kind === "direct") {
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        "**/api/trpc/**chat.getConversation**",
        async (route) => {
          await loaded;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        await page.goto("/");
        await expect(page.locator("textarea[data-chat-input]")).toBeDisabled();
      } finally {
        release();
      }
    }
    const input = page.locator("textarea[data-chat-input]");
    await expect(input).toBeEnabled();
    const procedure =
      kind === "direct" ? "chat.sendMessage" : "server.sendMessage";
    const requests: unknown[] = [];
    await page.route(
      (url) =>
        url.pathname.slice("/api/trpc/".length).split(",").includes(procedure),
      async (route) => {
        const url = new URL(route.request().url());
        const index = url.pathname
          .slice("/api/trpc/".length)
          .split(",")
          .indexOf(procedure);
        const payload = route.request().postDataJSON() as Record<
          string,
          unknown
        >;
        requests.push(
          url.searchParams.get("batch") === "1" ? payload[index] : payload,
        );
        if (requests.length === 1) {
          await route.fetch();
          await route.abort("failed");
        } else {
          await route.continue();
        }
      },
    );
    const content = `retry-${kind}-${runId}`;
    await input.fill(content);
    await input.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    await expect(input).toHaveValue(content);
    await input.press("Enter");
    await expect(
      page.locator('article[aria-live="polite"]').filter({ hasText: content }),
    ).toHaveCount(0);
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toEqual(requests[0]);
    const messages =
      kind === "direct"
        ? await prisma.directMessage.findMany({
            where: { senderId: ownerId, content },
          })
        : await prisma.serverMessage.findMany({
            where: { senderId: ownerId, content },
          });
    expect(messages).toHaveLength(1);
    expect(
      await prisma.chatEvent.count({
        where: {
          kind,
          payload: { path: ["messageId"], equals: messages[0]!.id },
        },
      }),
    ).toBe(1);
  });
}

test("グループの作成・名前変更・招待・退出を別の参加者へ反映する", async ({
  page,
  browser,
}) => {
  await login(page);
  const client = apiClient(page);
  const third = await prisma.user.create({
    data: { userId: `e2e_third_${userIdRunId}`, name: "Third" },
  });
  let createdGroupId: string | undefined;
  const context = await browser.newContext();
  try {
    await prisma.friendship.create({
      data: { userId: ownerId, friendId: third.id },
    });
    const peer = await context.newPage();
    await login(peer, memberEmail);
    await peer.goto("/");
    const dialog = await openGroup(peer);
    const group = await client.group.create.mutate({
      memberIds: [memberId, third.id],
      name: `live-group-${runId}`,
    });
    createdGroupId = group.id;
    const groupButton = dialog
      .getByRole("button")
      .filter({ hasText: `live-group-${runId}` });
    await expect(groupButton).toBeVisible();
    await groupButton.click();
    const content = `removed-group-content-${runId}`;
    const sent = await client.group.sendMessage.mutate({
      groupId: group.id,
      content,
      clientId: crypto.randomUUID(),
    });
    await expect(
      dialog.locator("article").filter({ hasText: content }),
    ).toBeVisible();
    await client.group.update.mutate({
      groupId: group.id,
      name: `renamed-group-${runId}`,
    });
    await expect(
      dialog.getByText(`renamed-group-${runId}`, { exact: true }).first(),
    ).toBeVisible();
    await client.group.removeMember.mutate({ groupId: group.id, memberId });
    await expect(
      apiClient(peer).group.getMessage.query({
        groupId: group.id,
        messageId: sent.id,
      }),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
    await expect(
      dialog.getByText(`renamed-group-${runId}`, { exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.locator("article").filter({ hasText: content }),
    ).toHaveCount(0);
    await client.group.addMembers.mutate({
      groupId: group.id,
      memberIds: [memberId],
    });
    await expect(
      dialog.getByText(`renamed-group-${runId}`, { exact: true }).first(),
    ).toBeVisible();
    await apiClient(peer).group.leave.mutate({ groupId: group.id });
    await expect(
      dialog.getByText(`renamed-group-${runId}`, { exact: true }),
    ).toHaveCount(0);
  } finally {
    await context.close();
    if (createdGroupId)
      await prisma.groupConversation.deleteMany({
        where: { id: createdGroupId },
      });
    await prisma.user.delete({ where: { id: third.id } });
  }
});

test("同じ添付の同時送信は一件だけ保存する", async ({ page }) => {
  await login(page);
  const client = apiClient(page);
  const attachment = await prisma.messageAttachment.create({
    data: {
      uploaderId: ownerId,
      kind: "LINK",
      externalUrl: "https://example.com/",
      fileName: "example.com",
      mimeType: "text/uri-list",
      size: 0,
      expiresAt: new Date(Date.now() + 3600000),
    },
  });
  const content = `concurrent-attachment-${runId}`;
  const results = await Promise.allSettled([
    client.server.sendMessage.mutate({
      serverId,
      channelId,
      content,
      clientId: crypto.randomUUID(),
      attachmentIds: [attachment.id],
    }),
    client.group.sendMessage.mutate({
      groupId,
      content,
      clientId: crypto.randomUUID(),
      attachmentIds: [attachment.id],
    }),
  ]);
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1,
  );
  const counts = await Promise.all([
    prisma.serverMessage.count({ where: { serverId, content } }),
    prisma.groupMessage.count({ where: { groupId, content } }),
  ]);
  expect(counts[0] + counts[1]).toBe(1);
  const stored = await prisma.messageAttachment.findUniqueOrThrow({
    where: { id: attachment.id },
  });
  expect(
    [
      stored.directMessageId,
      stored.serverMessageId,
      stored.groupMessageId,
    ].filter(Boolean),
  ).toHaveLength(1);
});

test("既読APIは双方向のブロックと共通レート制限を適用する", async ({
  page,
}) => {
  await login(page);
  const client = apiClient(page);
  const message = await prisma.directMessage.create({
    data: { senderId: memberId, receiverId: ownerId, content: "read guard" },
  });
  const input = { friendId: memberId, messageId: message.id };
  for (const [blockerId, blockedId] of [
    [ownerId, memberId],
    [memberId, ownerId],
  ] as const) {
    const block = await prisma.userBlock.create({
      data: { blockerId, blockedId },
    });
    try {
      await expect(
        client.chat.markConversationRead.mutate(input),
      ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });
      expect(
        (
          await prisma.directMessage.findUniqueOrThrow({
            where: { id: message.id },
          })
        ).readAt,
      ).toBeNull();
    } finally {
      await prisma.userBlock.delete({ where: { id: block.id } });
    }
  }
  const key = createRateLimitKey("chat:read:user", ownerId);
  // Seed the same session-local wall time as the application's SQL writer.
  await prisma.$executeRaw`
    INSERT INTO "RateLimitBucket" ("key", "count", "resetAt", "updatedAt")
    VALUES (${key}, 120, CURRENT_TIMESTAMP + INTERVAL '1 minute', CURRENT_TIMESTAMP)
    ON CONFLICT ("key") DO UPDATE SET "count" = 120, "resetAt" = EXCLUDED."resetAt"
  `;
  try {
    await expect(
      client.chat.markConversationRead.mutate(input),
    ).rejects.toMatchObject({ data: { code: "TOO_MANY_REQUESTS" } });
    await expect(
      client.server.markChannelRead.mutate({
        serverId,
        channelId,
        messageId: "unused",
      }),
    ).rejects.toMatchObject({ data: { code: "TOO_MANY_REQUESTS" } });
    expect(
      (
        await prisma.directMessage.findUniqueOrThrow({
          where: { id: message.id },
        })
      ).readAt,
    ).toBeNull();
  } finally {
    await prisma.rateLimitBucket.deleteMany({ where: { key } });
  }
  await client.chat.markConversationRead.mutate(input);
  expect(
    (
      await prisma.directMessage.findUniqueOrThrow({
        where: { id: message.id },
      })
    ).readAt,
  ).not.toBeNull();
});

async function addGroupLink(dialog: Locator, url: string) {
  await dialog.getByRole("button", { name: "URLカード" }).click();
  await dialog.getByPlaceholder("https://…").fill(url);
  await dialog.getByRole("button", { name: "追加", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "添付を外す" })).toHaveCount(
    1,
  );
}

for (const retry of [false, true]) {
  const mode = retry ? "再試行" : "通常送信";
  test(`グループ送信中に次の下書きを書いても送信済みの添付を持ち越さない（${mode}）`, async ({
    page,
  }) => {
    await login(page);
    const dialog = await openGroup(page);
    if (retry) await page.setViewportSize({ width: 375, height: 667 });
    const input = dialog.getByPlaceholder("グループへメッセージ");
    const send = dialog.getByRole("button", { name: "送信", exact: true });
    const remove = dialog.getByRole("button", { name: "添付を外す" });
    const first = `first-group-${retry}-${runId}`;
    const next = `next-group-${retry}-${runId}`;
    const firstUrl = `https://example.com/${first}`;
    const nextUrl = `https://example.com/${next}`;
    const endpoint = "**/api/trpc/**group.sendMessage**";
    await input.fill(first);
    await addGroupLink(dialog, firstUrl);
    if (retry) {
      await page.route(endpoint, (route) => route.abort("failed"), {
        times: 1,
      });
      await send.click();
      await expect(
        dialog.getByRole("status", { name: "操作結果" }),
      ).toBeVisible();
      await expect(input).toHaveValue(first);
      await expect(remove).toHaveCount(1);
    }

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      endpoint,
      async (route) => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    try {
      const request = page.waitForRequest(endpoint);
      await send.click();
      await request;
      await expect(send).toBeDisabled();
      await input.fill(next);
    } finally {
      release();
    }
    await expect(send).toBeEnabled();
    await expect(
      dialog.locator("article").filter({ hasText: first }),
    ).toBeVisible();
    await expect(input).toHaveValue(next);
    await expect(remove).toHaveCount(0);
    await addGroupLink(dialog, nextUrl);
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(remove).toHaveCount(0);
    for (const [content, externalUrl] of [
      [first, firstUrl],
      [next, nextUrl],
    ] as const) {
      expect(
        await prisma.groupMessage.findMany({
          where: { groupId, content },
          select: { attachments: { select: { externalUrl: true } } },
        }),
      ).toEqual([{ attachments: [{ externalUrl }] }]);
    }
  });
}

test("グループ送信の完了時に編集中の下書きを消さない", async ({ page }) => {
  await login(page);
  const dialog = await openGroup(page);
  const input = dialog.getByPlaceholder("グループへメッセージ");
  for (const action of ["unchanged", "edit", "reopen", "reply"]) {
    let releaseResponse!: () => void;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    await page.route("**/api/trpc/**group.sendMessage**", async (route) => {
      const response = await route.fetch();
      requestStarted();
      await responseGate;
      await route.fulfill({ response });
    });
    const content = `draft-in-flight-${action}-${runId}`;
    await input.fill(content);
    await expect(
      dialog.getByRole("button", { name: "送信", exact: true }),
    ).toBeEnabled();
    await input.press("Enter");
    await started;
    const edit = action === "edit";
    try {
      if (edit) {
        await input.fill("次の文章");
        // Even retyping the sent text is a new edit, not the submitted draft.
        await input.fill(content);
      } else if (action === "reopen") {
        await page.setViewportSize({ width: 375, height: 667 });
        await dialog
          .getByRole("button", { name: "グループ一覧", exact: true })
          .click();
        await expect(input).toHaveCount(0);
        await dialog
          .getByRole("button", { name: new RegExp(`audit-group-${runId}`) })
          .click();
        await expect(input).toHaveValue(content);
      } else if (action === "reply") {
        await dialog
          .locator("article")
          .last()
          .getByRole("button", { name: "返信", exact: true })
          .click();
      }
    } finally {
      releaseResponse();
    }
    if (edit)
      await expect(
        dialog.getByRole("button", { name: "送信", exact: true }),
      ).toBeEnabled();
    await expect(input).toHaveValue(edit ? content : "");
    if (action === "reply")
      await expect(
        dialog.getByRole("button", { name: "返信を解除" }),
      ).toBeVisible();
    expect(
      await page.evaluate(
        (key) => localStorage.getItem(key),
        `connect:draft:${ownerId}:group:${groupId}`,
      ),
    ).toBe(edit ? content : null);
    await page.unroute("**/api/trpc/**group.sendMessage**");
  }
});

function createOtherGroup(name: string) {
  return prisma.groupConversation.create({
    data: {
      createdById: ownerId,
      name,
      members: {
        create: [{ userId: ownerId, role: "OWNER" }, { userId: memberId }],
      },
    },
  });
}

test("グループ送信中に会話を切り替えても送信済みの本文だけを下書きから消す", async ({
  page,
}) => {
  const otherName = `other-draft-${runId}`;
  const other = await createOtherGroup(otherName);
  try {
    await login(page);
    const dialog = await openGroup(page);
    const input = dialog.getByPlaceholder("グループへメッセージ");
    const original = dialog.getByRole("button", {
      name: new RegExp(`audit-group-${runId}`),
    });
    const otherGroup = dialog.getByRole("button", {
      name: new RegExp(otherName),
    });
    await original.click();
    await expect(input).toHaveValue("");
    const endpoint = "**/api/trpc/**group.sendMessage**";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      endpoint,
      async (route) => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const content = `sent-before-switch-${runId}`;
    await input.fill(content);
    try {
      const request = page.waitForRequest(endpoint);
      await input.press("Enter");
      await request;
      await otherGroup.click();
      await expect(input).toHaveValue("");
      await input.fill("別の会話の下書き");
    } finally {
      release();
    }
    await expect(
      dialog.getByRole("button", { name: "送信", exact: true }),
    ).toBeEnabled();
    await expect(input).toHaveValue("別の会話の下書き");
    await original.click();
    await expect(
      dialog.locator("article").filter({ hasText: content }),
    ).toHaveCount(1);
    await expect(input).toHaveValue("");
    await otherGroup.click();
    await expect(input).toHaveValue("別の会話の下書き");
  } finally {
    await prisma.groupConversation.delete({ where: { id: other.id } });
  }
});

test("グループDMの返信下書きを再読み込みしても通常送信にならない", async ({
  page,
}) => {
  const target = await prisma.groupMessage.create({
    data: { groupId, senderId: memberId, content: `target-${runId}` },
  });
  await login(page);
  const dialog = await openGroup(page);
  const input = dialog.getByPlaceholder("グループへメッセージ");
  await dialog
    .locator("article")
    .filter({ hasText: target.content })
    .getByRole("button", { name: "返信", exact: true })
    .click();
  const content = `reply-draft-${runId}`;
  await input.fill(content);
  await expect(dialog.getByText(`返信: ${target.content}`)).toBeVisible();
  await page.reload();
  await openGroup(page);
  await expect(input).toHaveValue(content);
  await expect(dialog.getByText(`返信: ${target.content}`)).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "返信を解除" })).toHaveCount(
    0,
  );
  expect(
    await prisma.groupMessage.findMany({
      where: { groupId, senderId: ownerId, content },
      select: { replyToId: true },
    }),
  ).toEqual([{ replyToId: target.id }]);
});

test("グループDMの返信下書きで返信先が消えたら解除するまで送信しない", async ({
  page,
}) => {
  const target = await prisma.groupMessage.create({
    data: { groupId, senderId: memberId, content: `removed-${runId}` },
  });
  await login(page);
  const dialog = await openGroup(page);
  const input = dialog.getByPlaceholder("グループへメッセージ");
  const send = dialog.getByRole("button", { name: "送信", exact: true });
  const content = `missing-reply-${runId}`;
  await input.fill(content);
  await dialog
    .locator("article")
    .filter({ hasText: target.content })
    .getByRole("button", { name: "返信", exact: true })
    .click();
  await prisma.groupMessage.delete({ where: { id: target.id } });
  await page.reload();
  await openGroup(page);
  await expect(input).toHaveValue(content);
  const warning = dialog.getByText(/返信先を確認できません/);
  await expect(warning).toBeVisible();
  await expect(send).toBeDisabled();
  await input.press("Enter");
  await expect(input).toHaveValue(content);
  const cancel = dialog.getByRole("button", { name: "返信を解除" });
  for (const width of [768, 414, 320, 375]) {
    await page.setViewportSize({ width, height: 667 });
    await expect(warning).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
  }
  await cancel.click();
  await expect(send).toBeEnabled();
  await page.reload();
  await openGroup(page);
  await expect(input).toHaveValue(content);
  await expect(cancel).toHaveCount(0);
  await send.click();
  await expect(input).toHaveValue("");
  expect(
    await prisma.groupMessage.findMany({
      where: { groupId, senderId: ownerId, content },
      select: { replyToId: true },
    }),
  ).toEqual([{ replyToId: null }]);
});

test("グループ送信の応答を別の会話で失っても添付と返信を含めて重複なく再送できる", async ({
  page,
}) => {
  const otherName = `other-retry-${runId}`;
  const other = await createOtherGroup(otherName);
  try {
    // Use the second participant so these switches don't share the owner's
    // group-list request budget with the pagination tests.
    await login(page, memberEmail);
    const dialog = await openGroup(page);
    const input = dialog.getByPlaceholder("グループへメッセージ");
    const send = dialog.getByRole("button", { name: "送信", exact: true });
    const remove = dialog.getByRole("button", { name: "添付を外す" });
    const reply = dialog.getByRole("button", { name: "返信を解除" });
    const original = dialog.getByRole("button", {
      name: new RegExp(`audit-group-${runId}`),
    });
    const otherGroup = dialog.getByRole("button", {
      name: new RegExp(otherName),
    });
    await original.click();
    await dialog
      .locator("article")
      .last()
      .getByRole("button", { name: "返信", exact: true })
      .click();
    const content = `retry-attachment-${runId}`;
    await input.fill(content);
    await addGroupLink(dialog, `https://example.com/${content}`);
    await expect(reply).toBeVisible();

    const endpoint = "**/api/trpc/**group.sendMessage**";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      endpoint,
      async (route) => {
        await route.fetch();
        await gate;
        await route.abort("failed");
      },
      { times: 1 },
    );
    const first = page.waitForRequest(endpoint);
    try {
      await input.press("Enter");
      await first;
      await otherGroup.click();
      await expect(input).toHaveValue("");
      await input.fill("別の会話の新しい下書き");
      await expect(send).toBeDisabled();
    } finally {
      release();
    }
    await expect(send).toBeEnabled();
    await expect(input).toHaveValue("別の会話の新しい下書き");
    await expect(remove).toHaveCount(0);
    await expect(reply).toHaveCount(0);
    await expect(dialog.getByRole("status", { name: "操作結果" })).toHaveCount(
      0,
    );
    await original.click();
    await expect(input).toHaveValue(content);
    await expect(
      dialog.getByRole("status", { name: "操作結果" }),
    ).toBeVisible();
    await expect(remove).toHaveCount(1);
    await expect(reply).toBeVisible();
    const retry = page.waitForRequest(endpoint);
    await send.click();
    await expect(input).toHaveValue("");
    expect(
      await prisma.groupMessage.count({ where: { groupId, content } }),
    ).toBe(1);
    expect((await retry).postData()).toBe((await first).postData());
    await expect(remove).toHaveCount(0);
    await expect(reply).toHaveCount(0);
    await otherGroup.click();
    await expect(input).toHaveValue("別の会話の新しい下書き");
  } finally {
    await prisma.groupConversation.delete({ where: { id: other.id } });
  }
});

test("スマホで送信失敗前にグループを開き直すと未編集のときだけ添付を戻す", async ({
  page,
}) => {
  await login(page, memberEmail);
  const dialog = await openGroup(page);
  await page.setViewportSize({ width: 375, height: 812 });
  const input = dialog.getByPlaceholder("グループへメッセージ");
  const remove = dialog.getByRole("button", { name: "添付を外す" });
  const endpoint = "**/api/trpc/**group.sendMessage**";
  const reopen = async () => {
    await dialog
      .getByRole("button", { name: "グループ一覧", exact: true })
      .click();
    await dialog
      .getByRole("button", { name: new RegExp(`audit-group-${runId}`) })
      .click();
  };
  for (const edit of [false, true]) {
    const content = `mobile-retry-${edit}-${runId}`;
    await input.fill(content);
    await addGroupLink(dialog, `https://example.com/${content}`);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      endpoint,
      async (route) => {
        await gate;
        await route.abort("failed");
      },
      { times: 1 },
    );
    try {
      const request = page.waitForRequest(endpoint);
      await input.press("Enter");
      await request;
      await reopen();
      await expect(input).toHaveValue(content);
      if (edit) await input.fill("次の文章");
    } finally {
      release();
    }
    await expect(
      dialog.getByRole("status", { name: "操作結果" }),
    ).toBeVisible();
    await expect(input).toHaveValue(edit ? "次の文章" : content);
    await expect(remove).toHaveCount(edit ? 0 : 1);
    if (!edit) await remove.click();
    await reopen();
    await expect(input).toHaveValue(edit ? "次の文章" : content);
    await expect(remove).toHaveCount(0);
  }
});

test("スマホでグループ一覧へ戻り、会話を開くと最新位置を表示する", async ({
  page,
}) => {
  await login(page);
  const dialog = await openGroup(page);
  await page.setViewportSize({ width: 375, height: 550 });
  // Reopen after resizing to exercise the initial mobile scroll position.
  await dialog
    .getByRole("button", { name: "グループ一覧", exact: true })
    .click();
  await expect(dialog.locator("aside")).toBeVisible();
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toHaveCount(0);
  const group = await prisma.groupConversation.findUniqueOrThrow({
    where: { id: groupId },
  });
  await dialog
    .locator("aside")
    .getByRole("button")
    .filter({ hasText: group.name! })
    .click();
  const scroll = dialog.locator(".chat-scrollbar");
  await expect
    .poll(() =>
      scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop),
    )
    .toBeLessThanOrEqual(1);
  await scroll.evaluate((el) => {
    el.scrollTop = 0;
  });
  await dialog
    .getByPlaceholder("グループへメッセージ")
    .fill("スクロール位置を維持");
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(0);
});

test("グループの日時と操作メニューを狭い画面でも利用できる", async ({
  page,
}) => {
  const firstDay = new Date();
  firstDay.setDate(firstDay.getDate() + 3);
  firstDay.setHours(10, 0, 0, 0);
  const secondDay = new Date(firstDay);
  secondDay.setDate(secondDay.getDate() + 1);
  const content = `ui-message-${runId}`;
  await prisma.groupMessage.createMany({
    data: [firstDay, new Date(firstDay.getTime() + 60000), secondDay].map(
      (createdAt, index) => ({
        groupId,
        senderId: memberId,
        content: `${content}-${index}`,
        createdAt,
      }),
    ),
  });
  await login(page);
  const dialog = await openGroup(page);
  const input = dialog.getByPlaceholder("グループへメッセージ");
  const article = dialog.locator("article").filter({ hasText: `${content}-0` });
  await expect(article.locator("time")).toHaveAttribute(
    "datetime",
    firstDay.toISOString(),
  );
  const dateFormatter = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
  for (const day of [firstDay, secondDay]) {
    await expect(
      dialog.getByText(dateFormatter.format(day), { exact: true }),
    ).toHaveCount(1);
  }
  for (const width of [320, 375, 414, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await input.focus();
    await expect(dialog.locator("[data-chat-composer]")).toHaveCSS(
      "outline-width",
      "2px",
    );
    expect(
      await article.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    const trigger = article.getByRole("button", { name: "その他の操作" });
    await trigger.focus();
    await trigger.press("Enter");
    const quote = page.getByRole("menuitem", { name: "引用", exact: true });
    await expect(quote).toBeFocused();
    const menuBounds = await page.getByRole("menu").boundingBox();
    expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
    expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(width);
    await quote.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.click();
    await quote.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(`> ${content}-0\n`);
    await input.fill("");
    await trigger.click();
    await page.getByRole("menuitem", { name: "保存", exact: true }).click();
    await trigger.click();
    await page.getByRole("menuitem", { name: "保存解除", exact: true }).click();
    await trigger.click();
    await page.getByRole("menuitem", { name: "通報", exact: true }).click();
    const report = page.getByRole("dialog", {
      name: "メッセージを通報",
      exact: true,
    });
    await expect(report).toBeVisible();
    await report
      .getByRole("button", { name: "キャンセル", exact: true })
      .click();
    await expect(report).toHaveCount(0);
  }
});

test("共通入力欄とグループで変換中は送信せずEnterで送信する", async ({
  page,
}) => {
  await login(page);
  for (const kind of ["server", "group"] as const) {
    const container = kind === "group" ? await openGroup(page) : page;
    const input = container.locator("textarea[data-chat-input]");
    const requests: string[] = [];
    await page.route(`**/api/trpc/**${kind}.sendMessage**`, async (route) => {
      requests.push(route.request().postData() ?? "");
      await route.continue();
    });
    const content = `keyboard-${kind}-${runId}`;
    await input.fill(content);
    await expect(container.locator("[data-chat-composer]")).toHaveCSS(
      "outline-width",
      "2px",
    );
    await input.dispatchEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
    });
    await input.dispatchEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
    });
    await expect(input).toHaveValue(content);
    await input.press("Shift+Enter");
    await expect(input).toHaveValue(`${content}\n`);
    expect(requests).toHaveLength(0);
    await input.press("Enter");
    await expect.poll(() => requests.length).toBe(1);
    await expect(input).toHaveValue("");
  }
});

test("リアルタイム切断時は定期更新への切り替えを表示する", async ({ page }) => {
  await page.route("**/api/chat/events", (route) => route.abort("failed"));
  await login(page);
  await expect(page.getByRole("status", { name: "接続状態" })).toContainText(
    "再接続中",
  );
  const dialog = await openGroup(page);
  await expect(dialog.getByRole("status", { name: "接続状態" })).toContainText(
    "定期的に更新",
  );
});

test("再マッチは成立済みの同意を再利用せず解除とブロックで希望を取り消す", async ({
  page,
  browser,
}) => {
  const now = new Date();
  const match = await prisma.matchingResult.create({
    data: {
      firstUserId: ownerId,
      secondUserId: memberId,
      topic: "GAME",
      rematchRequest: {
        create: {
          firstUserRequestedAt: now,
          secondUserRequestedAt: now,
          expiresAt: new Date(Date.now() + 86_400_000),
          status: "MATCHED",
        },
      },
    },
  });
  const member = await prisma.user.findUniqueOrThrow({
    where: { id: memberId },
  });
  const memberContext = await browser.newContext();
  try {
    await prisma.friendship.deleteMany({
      where: {
        OR: [
          { userId: ownerId, friendId: memberId },
          { userId: memberId, friendId: ownerId },
        ],
      },
    });
    await login(page);
    const client = apiClient(page);
    expect(
      (await client.chat.requestRematch.mutate({ matchId: match.id })).status,
    ).toBe("requested");
    expect(
      await prisma.friendship.count({
        where: { userId: ownerId, friendId: memberId },
      }),
    ).toBe(0);
    const memberPage = await memberContext.newPage();
    await login(memberPage, memberEmail);
    expect(
      (
        await apiClient(memberPage).chat.requestRematch.mutate({
          matchId: match.id,
        })
      ).status,
    ).toBe("matched");
    await client.friend.removeFriend.mutate({ userId: member.userId });
    expect(
      await prisma.rematchRequest.findUnique({
        where: { matchingResultId: match.id },
      }),
    ).toBeNull();
    expect(
      (await client.chat.requestRematch.mutate({ matchId: match.id })).status,
    ).toBe("requested");
    await client.friend.blockUser.mutate({ userId: member.userId });
    expect(
      await prisma.rematchRequest.findUnique({
        where: { matchingResultId: match.id },
      }),
    ).toBeNull();
  } finally {
    await memberContext.close();
    await prisma.matchingResult.delete({ where: { id: match.id } });
    await prisma.userBlock.deleteMany({
      where: { blockerId: ownerId, blockedId: memberId },
    });
    await prisma.friendship.createMany({
      data: [
        { userId: ownerId, friendId: memberId },
        { userId: memberId, friendId: ownerId },
      ],
      skipDuplicates: true,
    });
    await prisma.groupConversationMember.createMany({
      data: [{ groupId, userId: memberId }],
      skipDuplicates: true,
    });
  }
});

test("別トピックで分析を拒否した後の発言を過去の同意へ含めない", async ({
  page,
}) => {
  const start = new Date(Date.now() - 7_200_000);
  const next = new Date(Date.now() - 3_600_000);
  const games = "マインクラフトの建築が好きです";
  const matchIds: string[] = [];
  const messageIds: string[] = [];
  try {
    for (const [topic, consent, createdAt] of [
      ["GAME", true, start],
      ["WORRIES", false, next],
    ] as const) {
      matchIds.push(
        (
          await prisma.matchingResult.create({
            data: {
              firstUserId: ownerId,
              secondUserId: memberId,
              topic,
              createdAt,
              firstUserConversationConsent: consent,
            },
          })
        ).id,
      );
    }
    for (const [content, createdAt] of [
      [games, new Date(start.getTime() + 1000)],
      ["分析に含めない仕事の悩みです", new Date(next.getTime() + 1000)],
    ] as const) {
      messageIds.push(
        (
          await prisma.directMessage.create({
            data: {
              senderId: ownerId,
              receiverId: memberId,
              content,
              createdAt,
            },
          })
        ).id,
      );
    }
    await login(page);
    const client = apiClient(page);
    await prisma.matchingQueue.create({
      data: {
        userId: ownerId,
        topic: "GAME",
        matchedUserId: memberId,
        matchingResultId: matchIds[0],
      },
    });
    await client.chat.matchRandom.mutate({ topic: "GAME" });
    const profile = await prisma.matchingTopicProfile.findUniqueOrThrow({
      where: { userId_topic: { userId: ownerId, topic: "GAME" } },
    });
    expect(profile.sampleCount).toBe(1);
    expect(profile.vector).toEqual(createMatchingTopicVector([games]));
    await client.chat.cancelMatching.mutate();
  } finally {
    await prisma.matchingQueue.deleteMany({ where: { userId: ownerId } });
    await prisma.matchingResult.deleteMany({ where: { id: { in: matchIds } } });
    await prisma.directMessage.deleteMany({
      where: { id: { in: messageIds } },
    });
    await prisma.matchingTopicProfile.deleteMany({
      where: { userId: ownerId },
    });
  }
});

test("共有グループの所有者を削除して他の参加者の履歴を消せない", async ({
  page,
}) => {
  const actor = await prisma.user.create({
    data: {
      email: `delete-guard-${runId}@example.com`,
      emailVerified: new Date(),
      userId: `delete_guard_${userIdRunId}`,
      name: "Deletion Guard",
      passwordHash: await bcrypt.hash(password, 4),
    },
  });
  const group = await prisma.groupConversation.create({
    data: {
      createdById: actor.id,
      name: `delete-guard-${runId}`,
      members: {
        create: [{ userId: actor.id, role: "OWNER" }, { userId: memberId }],
      },
      messages: {
        create: { senderId: memberId, content: "残すべき他の参加者の発言" },
      },
    },
  });
  try {
    await page.goto("/auth/login?callbackUrl=%2Fprofile");
    await page.getByLabel("メールアドレス").fill(actor.email!);
    await page.getByLabel("パスワード").fill(password);
    await page.getByRole("button", { name: "ログイン", exact: true }).click();
    await expect(
      page.getByText(
        "所有中のグループDMに他のメンバーがいる場合も削除できません。",
        { exact: false },
      ),
    ).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    await page
      .getByRole("textbox", { name: /確認のため現在のユーザーID/ })
      .fill(actor.userId);
    expect(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <=
          document.documentElement.clientWidth,
      ),
    ).toBe(true);
    page.once("dialog", (dialog) => void dialog.accept());
    await page
      .getByRole("button", { name: "アカウントを削除", exact: true })
      .click();
    await expect(page.locator("main").getByRole("alert")).toContainText(
      "所有中のグループDMに他のメンバーがいるため削除できません",
    );
    expect(await prisma.user.count({ where: { id: actor.id } })).toBe(1);
    expect(
      await prisma.groupMessage.count({
        where: { groupId: group.id, senderId: memberId },
      }),
    ).toBe(1);
  } finally {
    await prisma.groupConversation.deleteMany({ where: { id: group.id } });
    await prisma.user.deleteMany({ where: { id: actor.id } });
  }
});

test("添付の完了前にグループを切り替えても別の会話へ追加しない", async ({
  page,
}) => {
  const other = await prisma.groupConversation.create({
    data: {
      createdById: ownerId,
      name: `other-upload-${runId}`,
      members: {
        create: [{ userId: ownerId, role: "OWNER" }, { userId: memberId }],
      },
    },
  });
  try {
    await login(page);
    const dialog = await openGroup(page);
    await dialog
      .getByRole("button", { name: new RegExp(`audit-group-${runId}`) })
      .click();
    // Do not release this upload. Leaving the draft must cancel it.
    await page.route("**/api/attachments", () => undefined);
    const started = page.waitForRequest("**/api/attachments");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "private.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.7"),
    });
    const upload = await started;
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (request) => request === upload,
    });
    const pendingInput = dialog.getByPlaceholder("グループへメッセージ");
    await pendingInput.fill("添付の準備中");
    await expect(
      dialog.getByRole("button", { name: "送信", exact: true }),
    ).toBeDisabled();
    await pendingInput.press("Enter");
    await expect(pendingInput).toHaveValue("添付の準備中");
    await dialog.getByRole("button", { name: new RegExp(other.name!) }).click();
    await cancelled;
    await expect(
      dialog.getByRole("heading", { name: other.name!, exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText("private.pdf", { exact: true })).toHaveCount(
      0,
    );
    await expect(
      dialog.getByRole("button", { name: "送信", exact: true }),
    ).toBeDisabled();
    const content = `safe-upload-switch-${runId}`;
    const input = dialog.getByPlaceholder("グループへメッセージ");
    await input.fill(content);
    await dialog.getByRole("button", { name: "送信", exact: true }).click();
    await expect
      .poll(() =>
        prisma.groupMessage.count({ where: { groupId: other.id, content } }),
      )
      .toBe(1);
    await dialog
      .getByRole("button", { name: new RegExp(`audit-group-${runId}`) })
      .click();
    await expect(pendingInput).toHaveValue("添付の準備中");
    await expect(dialog.getByText("private.pdf", { exact: true })).toHaveCount(
      0,
    );
  } finally {
    await page.unroute("**/api/attachments");
    await prisma.groupConversation.deleteMany({ where: { id: other.id } });
  }
});

test("イベントの採番と確定を直列化して小さいIDの取りこぼしを防ぐ", async () => {
  const firstMessage = `ordered-first-${runId}`;
  const secondMessage = `ordered-second-${runId}`;
  let release!: () => void;
  let inserted!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    inserted = resolve;
  });
  const first = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(1163281236, 1)::text`;
      const event = await tx.chatEvent.create({
        data: getChatEventRecord({
          kind: "direct",
          change: "created",
          messageId: firstMessage,
          userIds: [ownerId],
        }),
      });
      inserted();
      await gate;
      return event;
    },
    { timeout: 15000 },
  );
  let second: Promise<void> | undefined;
  try {
    await ready;
    second = publishChatEvent(prisma, {
      kind: "direct",
      change: "created",
      messageId: secondMessage,
      userIds: [ownerId],
    });
    await expect
      .poll(async () => {
        const locks = await prisma.$queryRaw<
          Array<{ count: bigint }>
        >`SELECT count(*) AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = 1163281236 AND objid = 1 AND NOT granted`;
        return Number(locks[0]?.count ?? 0);
      })
      .toBeGreaterThan(0);
    expect(
      await prisma.chatEvent.count({
        where: { payload: { path: ["messageId"], equals: secondMessage } },
      }),
    ).toBe(0);
    release();
    const firstEvent = await first;
    await second;
    const secondEvent = await prisma.chatEvent.findFirstOrThrow({
      where: { payload: { path: ["messageId"], equals: secondMessage } },
    });
    expect(secondEvent.id > firstEvent.id).toBe(true);
  } finally {
    release();
    await Promise.allSettled([first, second]);
    await prisma.chatEvent.deleteMany({
      where: {
        OR: [firstMessage, secondMessage].map((messageId) => ({
          payload: { path: ["messageId"], equals: messageId },
        })),
      },
    });
  }
});

test("期限切れの待機をマッチ対象にせずハートビートでも復活させない", async ({
  page,
  browser,
}) => {
  const peerContext = await browser.newContext();
  const stale = new Date(Date.now() - 120000);
  try {
    await prisma.friendship.deleteMany({
      where: {
        OR: [
          { userId: ownerId, friendId: memberId },
          { userId: memberId, friendId: ownerId },
        ],
      },
    });
    await prisma.matchingQueue.create({
      data: { userId: memberId, topic: "WORRIES", updatedAt: stale },
    });
    await login(page);
    const peer = await peerContext.newPage();
    await login(peer, memberEmail);
    const peerApi = apiClient(peer);
    expect((await peerApi.chat.getMatchingStatus.query()).status).toBe("idle");
    expect((await peerApi.chat.heartbeatMatching.mutate()).active).toBe(false);
    expect(
      (await apiClient(page).chat.matchRandom.mutate({ topic: "WORRIES" }))
        .status,
    ).toBe("waiting");
    expect(
      await prisma.friendship.count({
        where: { userId: ownerId, friendId: memberId },
      }),
    ).toBe(0);
    const older = new Date(Date.now() - 30000);
    await prisma.matchingQueue.update({
      where: { userId: ownerId },
      data: { updatedAt: older },
    });
    expect((await apiClient(page).chat.heartbeatMatching.mutate()).active).toBe(
      true,
    );
    expect(
      (
        await prisma.matchingQueue.findUniqueOrThrow({
          where: { userId: ownerId },
        })
      ).updatedAt > older,
    ).toBe(true);
    expect(
      (await peerApi.chat.matchRandom.mutate({ topic: "WORRIES" })).status,
    ).toBe("matched");
  } finally {
    await peerContext.close();
    await prisma.matchingQueue.deleteMany({
      where: { userId: { in: [ownerId, memberId] } },
    });
    await prisma.matchingResult.deleteMany({
      where: {
        firstUserId: { in: [ownerId, memberId] },
        secondUserId: { in: [ownerId, memberId] },
        topic: "WORRIES",
      },
    });
    await prisma.friendship.createMany({
      data: [
        { userId: ownerId, friendId: memberId },
        { userId: memberId, friendId: ownerId },
      ],
      skipDuplicates: true,
    });
  }
});

test("グループDM一覧の初回取得に失敗しても空と表示せず、再試行で会話を開ける", async ({
  page,
}) => {
  await login(page);
  const endpoint = /\/api\/trpc\/[^?]*group\.list/;
  await page.route(endpoint, (route) => route.abort("connectionreset"));
  await page.goto("/");
  await page
    .getByRole("button", { name: "グループDMを開く", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "グループDM", exact: true });
  const list = dialog.locator("aside");
  const empty = list.getByText("まだグループDMはありません。", { exact: true });
  await expect(list.getByRole("alert")).toHaveText(
    "グループDM一覧を読み込めませんでした。",
    { timeout: 15_000 },
  );
  await expect(empty).toHaveCount(0);

  await page.unroute(endpoint);
  await list
    .getByRole("button", { name: "再試行", exact: true })
    .press("Enter");
  const group = list.getByRole("button", {
    name: new RegExp(`audit-group-${runId}`),
  });
  await expect(group).toBeVisible();
  await group.click();
  await expect(dialog.getByPlaceholder("グループへメッセージ")).toBeEnabled();
  await expect(list.getByRole("alert")).toHaveCount(0);
});

test("グループを100件以上読み込み古い会話も両方の一覧から開ける", async ({
  page,
}) => {
  const ids = Array.from(
    { length: 102 },
    (_, i) => `pagination-${runId}-${String(i).padStart(3, "0")}`,
  );
  const timestamp = new Date(Date.now() - 86400000);
  const oldestName = `oldest-group-${runId}`;
  try {
    await prisma.groupConversation.createMany({
      data: ids.map((id, i) => ({
        id,
        createdById: ownerId,
        name: i === 0 ? oldestName : `page-group-${i}`,
        updatedAt: timestamp,
      })),
    });
    await prisma.groupConversationMember.createMany({
      data: ids.map((groupId) => ({
        groupId,
        userId: ownerId,
        role: "OWNER" as const,
      })),
    });
    await login(page);
    const client = apiClient(page);
    const first = await client.group.list.query();
    const second = await client.group.list.query({ cursor: first.nextCursor });
    expect(first.groups).toHaveLength(100);
    expect(second.groups.some((group) => group.id === ids[0])).toBe(true);
    expect(
      new Set([...first.groups, ...second.groups].map((group) => group.id))
        .size,
    ).toBe(first.groups.length + second.groups.length);
    await expect(
      client.group.list.query({ cursor: "invalid" }),
    ).rejects.toMatchObject({ data: { code: "BAD_REQUEST" } });
    await page.goto("/");
    await page
      .getByRole("button", { name: "グループをさらに表示", exact: true })
      .click();
    await page.getByRole("button").filter({ hasText: oldestName }).click();
    const dialog = page.getByRole("dialog", {
      name: "グループDM",
      exact: true,
    });
    await expect(
      dialog.getByRole("heading", { name: oldestName, exact: true }),
    ).toBeVisible();
    // A fresh page starts with only the first page cached.
    await page.reload();
    await page
      .getByRole("button", { name: "グループDMを開く", exact: true })
      .click();
    await dialog
      .getByRole("button", { name: "グループをさらに表示", exact: true })
      .click();
    await page.setViewportSize({ width: 375, height: 812 });
    await dialog
      .getByRole("button", { name: "グループ一覧", exact: true })
      .click();
    await dialog.getByRole("button").filter({ hasText: oldestName }).click();
    await expect(
      dialog.getByRole("heading", { name: oldestName, exact: true }),
    ).toBeVisible();
    await expect(dialog.getByPlaceholder("グループへメッセージ")).toBeEnabled();
    const searchable = `old-group-search-${runId}`;
    await prisma.groupMessage.create({
      data: {
        groupId: ids[0]!,
        senderId: ownerId,
        content: searchable,
      },
    });
    // Search must open an authorized group even when its list page is absent.
    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 812 });
      await page.reload();
      await page.getByRole("button", { name: "横断検索", exact: true }).click();
      const search = page.getByRole("dialog", {
        name: "横断検索",
        exact: true,
      });
      await search.getByPlaceholder("キーワード").fill(searchable);
      await search.getByRole("button").filter({ hasText: searchable }).click();
      await expect(
        dialog.getByRole("heading", { name: oldestName, exact: true }),
      ).toBeVisible();
      await expect(dialog.getByText(searchable, { exact: true })).toBeVisible();
    }
  } finally {
    await prisma.groupConversation.deleteMany({ where: { id: { in: ids } } });
  }
});

test("チャンネルを切り替えたら前の会話のURL添付をキャンセルする", async ({
  page,
}) => {
  const target = await prisma.serverChannel.create({
    data: { serverId, name: `upload-switch-${runId}` },
  });
  try {
    await login(page);
    // Hold the request; only navigation in the app should cancel it.
    await page.route("**/api/attachments", () => undefined);
    await page.getByRole("button", { name: "添付を追加", exact: true }).click();
    await page.getByRole("menuitem", { name: "URLカードを追加" }).click();
    const url = page.getByLabel("HTTPS URL");
    await url.fill("https://example.com/old-draft");
    const started = page.waitForRequest("**/api/attachments");
    await url.press("Enter");
    const upload = await started;
    const cancelled = page.waitForEvent("requestfailed", {
      predicate: (request) => request === upload,
    });
    await page.getByRole("button", { name: target.name, exact: true }).click();
    // Do not release the old upload first: changing conversations must cancel
    // it and leave the new composer fully usable, even on a slow connection.
    await cancelled;
    await expect(
      page.getByRole("button", { name: "添付を追加" }),
    ).toBeEnabled();
    await expect(page.getByLabel("HTTPS URL")).toHaveCount(0);
    await expect(
      page.getByRole("list", { name: "選択済みの添付" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "送信", exact: true }),
    ).toBeDisabled();
  } finally {
    await page.unroute("**/api/attachments");
    await prisma.serverChannel.deleteMany({ where: { id: target.id } });
  }
});

for (const kind of ["direct", "server"] as const) {
  test(`${kind}の本文を保存中に追記しても編集内容を失わず再保存できる`, async ({
    page,
  }) => {
    const original = `edit-${kind}-${runId}`;
    const data = { content: original, senderId: ownerId };
    const message =
      kind === "direct"
        ? await prisma.directMessage.create({
            data: { ...data, receiverId: memberId },
          })
        : await prisma.serverMessage.create({
            data: { ...data, channelId, serverId },
          });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await openAttachmentConversation(page, kind);
      const row = page.locator("article").filter({ hasText: original });
      await row.getByRole("button", { name: "メッセージ操作" }).click();
      await page
        .getByRole("menuitem", { name: "編集", exact: true })
        .press("Enter");
      const editor = page.locator("article form textarea");
      const save = page.getByRole("button", { name: "保存", exact: true });
      const endpoint = `**/api/trpc/**${kind === "direct" ? "chat" : "server"}.updateMessage**`;
      await page.route(
        endpoint,
        async (route) => {
          const response = await route.fetch();
          await gate;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      await editor.fill(`${original} 一度目`);
      const started = page.waitForRequest(endpoint);
      await save.click();
      await started;
      const latest = `${original} 一度目に追記`;
      await editor.fill(latest);
      await expect(save).toBeDisabled();
      release();
      await expect(save).toBeEnabled();
      await expect(editor).toHaveValue(latest);
      await save.click();
      await expect(editor).toHaveCount(0);
      await expect(row.getByText(latest, { exact: true })).toBeVisible();
    } finally {
      release();
      if (kind === "direct")
        await prisma.directMessage.delete({ where: { id: message.id } });
      else await prisma.serverMessage.delete({ where: { id: message.id } });
    }
  });
}

for (const height of [720, 260]) {
  test(`画面下部のメッセージ操作からポインターで編集を開ける (高さ${height}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height });
    const message = await prisma.serverMessage.create({
      data: {
        content: `menu-bottom-${runId}`,
        senderId: ownerId,
        serverId,
        channelId,
      },
    });
    try {
      await login(page);
      const row = page.locator("article").filter({ hasText: message.content });
      const trigger = row.getByRole("button", { name: "メッセージ操作" });
      await trigger.hover();
      await trigger.click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      const bounds = await menu.boundingBox();
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(height);
      if (height === 260) {
        expect(
          await menu.evaluate((el) => el.scrollHeight - el.clientHeight),
        ).toBeGreaterThan(0);
        await menu.hover();
        await page.mouse.wheel(0, height);
        await expect
          .poll(() => menu.evaluate((el) => el.scrollTop))
          .toBeGreaterThan(0);
      }
      const edit = menu.getByRole("menuitem", { name: "編集", exact: true });
      await expect(edit).toBeInViewport({ ratio: 1 });
      await edit.click();
      const editor = page.locator("article form textarea");
      await expect(editor).toHaveValue(message.content);
      await page
        .getByRole("button", { name: "キャンセル", exact: true })
        .click();
    } finally {
      await prisma.serverMessage.delete({ where: { id: message.id } });
    }
  });
}

test("会話を切り替えると返信先を解除し遅れた失敗でも別の会話へ戻さない", async ({
  page,
}) => {
  const target = await prisma.serverChannel.create({
    data: { serverId, name: `reply-switch-${runId}` },
  });
  const content = `reply-source-${runId}`;
  const message = await prisma.serverMessage.create({
    data: { serverId, channelId, senderId: memberId, content },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  try {
    await login(page);
    const chooseReply = async () => {
      // Initial scroll-to-latest can close a menu opened during navigation.
      await expect(async () => {
        await page
          .locator("article")
          .filter({ hasText: content })
          .getByRole("button", { name: "メッセージ操作" })
          .click();
        await page
          .getByRole("menuitem", { name: "返信", exact: true })
          .click({ timeout: 1000 });
      }).toPass({ timeout: 5000 });
      await expect(
        page.getByRole("button", { name: "返信を解除" }),
      ).toBeVisible();
    };
    await chooseReply();
    await page.getByRole("button", { name: target.name, exact: true }).click();
    await expect(page.getByRole("button", { name: "返信を解除" })).toHaveCount(
      0,
    );
    await page.getByRole("button", { name: "general", exact: true }).click();
    await chooseReply();
    await page.route(
      "**/api/trpc/**server.sendMessage**",
      async (route) => {
        started();
        await gate;
        await route.abort("failed");
      },
      { times: 1 },
    );
    const input = page.locator("textarea[data-chat-input]");
    await input.fill("失敗する返信");
    await input.press("Enter");
    await requested;
    await page.getByRole("button", { name: target.name, exact: true }).click();
    const failed = page.waitForEvent("requestfailed", {
      predicate: (request) => request.url().includes("server.sendMessage"),
    });
    release();
    await failed;
    await expect(page.getByRole("button", { name: "返信を解除" })).toHaveCount(
      0,
    );
    await input.fill(`safe-reply-switch-${runId}`);
    await input.press("Enter");
    await expect
      .poll(() =>
        prisma.serverMessage.count({
          where: {
            channelId: target.id,
            content: `safe-reply-switch-${runId}`,
            replyToId: null,
          },
        }),
      )
      .toBe(1);
  } finally {
    release();
    if (!page.isClosed())
      await page.unroute("**/api/trpc/**server.sendMessage**");
    await prisma.serverMessage.deleteMany({ where: { id: message.id } });
    await prisma.serverChannel.deleteMany({ where: { id: target.id } });
  }
});

test("ブラウザに購読が残っていてもサーバーで失効した通知を有効表示しない", async ({
  page,
}) => {
  const endpoint = `https://fcm.googleapis.com/fcm/send/test-${runId}`;
  await page.addInitScript(
    ({ endpoint }) => {
      const subscription = {
        endpoint,
        unsubscribe: async () => {
          document.documentElement.dataset.pushUnsubscribed = "true";
          return true;
        },
      };
      const registration = {
        pushManager: { getSubscription: async () => subscription },
      };
      Object.defineProperty(navigator.serviceWorker, "getRegistration", {
        value: async () => registration,
      });
    },
    { endpoint },
  );
  try {
    await login(page);
    const client = apiClient(page);
    await prisma.pushSubscription.create({
      data: {
        userId: ownerId,
        endpoint,
        auth: "a".repeat(22),
        p256dh: "b".repeat(87),
      },
    });
    expect(
      (await client.notification.getPushSubscription.query({ endpoint }))
        .subscribed,
    ).toBe(true);
    await page.getByRole("button", { name: "通知設定", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "通知設定", exact: true });
    await expect(
      dialog.getByRole("button", { name: "プッシュ通知を停止" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    // Password reset removes the server subscription while the browser keeps it.
    await prisma.pushSubscription.deleteMany({ where: { endpoint } });
    expect(
      (await client.notification.getPushSubscription.query({ endpoint }))
        .subscribed,
    ).toBe(false);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole("button", { name: "通知設定", exact: true }).click();
    await expect(
      dialog.getByRole("button", { name: "プッシュ通知を有効化" }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "プッシュ通知を停止" }),
    ).toHaveCount(0);
    await client.notification.subscribePush.mutate({
      endpoint,
      auth: Buffer.alloc(16).toString("base64url"),
      p256dh: Buffer.alloc(65).toString("base64url"),
    });
    expect(
      (await client.notification.getPushSubscription.query({ endpoint }))
        .subscribed,
    ).toBe(true);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "通知設定", exact: true }).click();
    await dialog.getByRole("button", { name: "プッシュ通知を停止" }).click();
    await expect(
      dialog.getByText("この端末のプッシュ通知を停止しました"),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "data-push-unsubscribed",
      "true",
    );
    expect(
      (await client.notification.getPushSubscription.query({ endpoint }))
        .subscribed,
    ).toBe(false);
  } finally {
    await prisma.pushSubscription.deleteMany({ where: { endpoint } });
  }
});

for (const kind of ["direct", "server"] as const) {
  test(`${kind}で入力直後に再読み込みしても下書きの末尾を失わない`, async ({
    page,
  }) => {
    await page.clock.install();
    await openAttachmentConversation(page, kind);
    if (kind === "server")
      await page.setViewportSize({ width: 375, height: 667 });
    const input = page.locator("textarea[data-chat-input]");
    const draft = `draft-${kind}-${runId}`;
    await input.fill(draft);
    // Save the initial text, then reload before the next debounced save can run.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await input.press("End");
    await page.keyboard.insertText("追記");
    await expect(input).toHaveValue(`${draft}追記`);
    await page.reload();
    await page.clock.resume();
    await expect(input).toHaveValue(`${draft}追記`);
    // The draft can restore before the conversation grants permission to send.
    await expect(input).toBeEnabled();

    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await input.clear();
    await page.reload();
    await page.clock.resume();
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
  });

  test(`${kind}で会話を切り替えた後の送信失敗は下書きが空のときだけ本文を戻す`, async ({
    page,
  }) => {
    await login(page);
    await page.goto("/");
    const input = page.locator("textarea[data-chat-input]");
    const openDirect = async () => {
      await page.getByRole("link", { name: "connect", exact: true }).click();
      await page
        .getByRole("button", { name: /E2E Member/ })
        .first()
        .click();
      await expect(input).toHaveAttribute("placeholder", /E2E Member/);
    };
    const openServer = async () => {
      await page.getByRole("button", { name: serverName, exact: true }).click();
      await page.getByRole("button", { name: "general", exact: true }).click();
      await expect(input).toHaveAttribute("placeholder", /#general/);
    };
    const openOriginal = kind === "direct" ? openDirect : openServer;
    const openOther = kind === "direct" ? openServer : openDirect;
    const procedure =
      kind === "direct" ? "chat.sendMessage" : "server.sendMessage";
    const endpoint = `**/api/trpc/**${procedure}**`;
    const key = `connect:draft:${ownerId}:${kind}:${kind === "direct" ? memberId : channelId}`;
    const readDraft = () =>
      page.evaluate((key) => localStorage.getItem(key), key);
    await openOriginal();
    for (const nextDraft of ["", "次に送る文章"]) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        endpoint,
        async (route) => {
          await gate;
          await route.abort("failed");
        },
        { times: 1 },
      );
      const content = `failed-${kind}-${runId}-${nextDraft ? "edited" : "retry"}`;
      await input.fill(content);
      const requested = page.waitForRequest(endpoint);
      await input.press("Enter");
      const request = await requested;
      try {
        await expect(input).toHaveValue("");
        if (nextDraft) await input.fill(nextDraft);
        await openOther();
        await input.fill("別の会話の下書き");
        await expect.poll(readDraft).toBe(nextDraft || null);
      } finally {
        release();
      }
      await expect.poll(() => request.failure()).toBeTruthy();
      await expect(input).toHaveValue("別の会話の下書き");
      await expect.poll(readDraft).toBe(nextDraft || content);
      await openOriginal();
      await expect(input).toHaveValue(nextDraft || content);
      if (!nextDraft) {
        await input.press("Enter");
        await expect(
          page.locator("article:not([aria-live])").filter({ hasText: content }),
        ).toHaveCount(1);
        await expect(input).toHaveValue("");
      }
    }
  });

  test(`${kind}の送信失敗後も新しい下書きを再読み込みで復元する`, async ({
    page,
  }) => {
    await login(page);
    if (kind === "direct") await page.goto("/");
    const input = page.locator("textarea[data-chat-input]");
    await expect(input).toBeEnabled();
    const procedure =
      kind === "direct" ? "chat.sendMessage" : "server.sendMessage";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    await page.route(
      `**/api/trpc/**${procedure}**`,
      async (route) => {
        started();
        await gate;
        await route.abort("failed");
      },
      { times: 1 },
    );
    try {
      await input.fill("失敗する最初の文章");
      await input.press("Enter");
      await requested;
      const newer = `newer-draft-${kind}-${runId}`;
      const key =
        kind === "direct"
          ? `connect:draft:${ownerId}:direct:${memberId}`
          : `connect:draft:${ownerId}:server:${channelId}`;
      await input.fill(newer);
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), key))
        .toBe(newer);
      const failed = page.waitForEvent("requestfailed", {
        predicate: (request) => request.url().includes(procedure),
      });
      release();
      await failed;
      await expect(
        page.getByRole("button", { name: "送信", exact: true }),
      ).toBeEnabled();
      await expect(input).toHaveValue(newer);
      expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe(
        newer,
      );
      await page.reload();
      await expect(input).toHaveValue(newer);
    } finally {
      release();
    }
  });
}

test("所有者の退出は同時のメンバー追加を待って共有グループを保護する", async ({
  page,
}) => {
  await login(page);
  const group = await prisma.groupConversation.create({
    data: {
      createdById: ownerId,
      members: { create: { userId: ownerId, role: "OWNER" } },
    },
  });
  let leaving: Promise<unknown> | undefined;
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "GroupConversation" WHERE "id" = ${group.id} FOR UPDATE`;
        leaving = apiClient(page)
          .group.leave.mutate({ groupId: group.id })
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
        await expect
          .poll(async () => {
            const rows = await tx.$queryRaw<Array<{ count: bigint }>>`
              SELECT count(*) AS count FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `;
            return Number(rows[0]?.count ?? 0);
          })
          .toBeGreaterThan(0);
        await tx.groupConversationMember.create({
          data: { groupId: group.id, userId: memberId },
        });
        await tx.groupMessage.create({
          data: {
            groupId: group.id,
            senderId: memberId,
            content: "保持すべき履歴",
          },
        });
      },
      { timeout: 15000 },
    );
    expect(await leaving).toMatchObject({
      error: { data: { code: "FORBIDDEN" } },
    });
    expect(
      await prisma.groupConversationMember.count({
        where: { groupId: group.id },
      }),
    ).toBe(2);
    expect(
      await prisma.groupMessage.count({ where: { groupId: group.id } }),
    ).toBe(1);
  } finally {
    await leaving;
    await prisma.groupConversation.deleteMany({ where: { id: group.id } });
  }
});

test("会話欄がスクロールしてもメンバー一覧のプロフィールメニューを操作できる", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 540 });
  await login(page);
  const viewport = page.locator("[data-chat-viewport]");
  await expect(
    viewport.getByText("履歴メッセージ 36", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(80);

  const roster = page.getByRole("complementary", { name: "メンバー一覧" });
  await roster
    .getByRole("button", {
      name: "E2E Memberのプロフィールを開く",
      exact: true,
    })
    .click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "ブロック", exact: true });
  await expect(item).toBeFocused();

  await viewport.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        el.addEventListener(
          "scroll",
          () => requestAnimationFrame(() => resolve()),
          { once: true },
        );
        el.scrollTop -= 48;
      }),
  );
  await expect(item).toBeFocused();

  await roster.dispatchEvent("scroll");
  await expect(item).toHaveCount(0);
});

test("候補取得後に相手の話題が変わった場合はマッチを確定しない", async ({
  page,
}) => {
  await login(page);
  let matching: Promise<unknown> | undefined;
  try {
    await prisma.friendship.deleteMany({
      where: {
        OR: [
          { userId: ownerId, friendId: memberId },
          { userId: memberId, friendId: ownerId },
        ],
      },
    });
    await prisma.matchingQueue.create({
      data: { userId: memberId, topic: "GAME" },
    });
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${memberId} FOR UPDATE`;
        matching = apiClient(page)
          .chat.matchRandom.mutate({ topic: "GAME" })
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
        await expect
          .poll(async () => {
            const rows = await tx.$queryRaw<Array<{ count: bigint }>>`
              SELECT count(*) AS count FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `;
            return Number(rows[0]?.count ?? 0);
          })
          .toBeGreaterThan(0);
        await tx.matchingQueue.update({
          where: { userId: memberId },
          data: { topic: "WORRIES" },
        });
      },
      { timeout: 15000 },
    );
    expect(await matching).toMatchObject({
      value: { status: "waiting", topic: "GAME" },
    });
    expect(
      await prisma.matchingQueue.findUnique({ where: { userId: memberId } }),
    ).toMatchObject({ topic: "WORRIES", matchedUserId: null });
    expect(
      await prisma.friendship.count({
        where: { userId: ownerId, friendId: memberId },
      }),
    ).toBe(0);
  } finally {
    await matching;
    await prisma.matchingQueue.deleteMany({
      where: { userId: { in: [ownerId, memberId] } },
    });
    await prisma.friendship.createMany({
      data: [
        { userId: ownerId, friendId: memberId },
        { userId: memberId, friendId: ownerId },
      ],
      skipDuplicates: true,
    });
  }
});

for (const kind of ["direct", "server", "group"] as const) {
  test(`${kind}は下書きストレージが使えない端末でも送信できる`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const storage = window.localStorage;
      Object.defineProperty(window, "localStorage", {
        value: new Proxy(storage, {
          get(target, property) {
            if (property === "getItem")
              return (key: string) => {
                if (key.startsWith("connect:draft:"))
                  throw new DOMException("draft read blocked", "SecurityError");
                return target.getItem(key);
              };
            if (property === "setItem")
              return (key: string, value: string) => {
                if (key.startsWith("connect:draft:")) {
                  document.documentElement.dataset.failedDraftSave = value;
                  throw new DOMException(
                    "draft storage full",
                    "QuotaExceededError",
                  );
                }
                target.setItem(key, value);
              };
            if (property === "removeItem")
              return (key: string) => {
                if (key.startsWith("connect:draft:"))
                  throw new DOMException(
                    "draft removal blocked",
                    "SecurityError",
                  );
                target.removeItem(key);
              };
            if (property === "key") return target.key.bind(target);
            if (property === "clear") return target.clear.bind(target);
            return Reflect.get(target, property, target) as unknown;
          },
        }),
      });
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (kind === "group") await login(page);
    else await openAttachmentConversation(page, kind);
    const container = kind === "group" ? await openGroup(page) : page;
    const input = container.locator("textarea[data-chat-input]");
    const content = `storage-unavailable-${kind}-${runId}`;
    await input.fill(content);
    await expect(page.locator("html")).toHaveAttribute(
      "data-failed-draft-save",
      content,
    );
    await expect(input).toHaveValue(content);
    await input.press("Enter");
    await expect
      .poll(() => {
        const where = { senderId: ownerId, content };
        if (kind === "direct") return prisma.directMessage.count({ where });
        if (kind === "server") return prisma.serverMessage.count({ where });
        return prisma.groupMessage.count({ where });
      })
      .toBe(1);
    await expect(input).toHaveValue("");
    expect(errors).toEqual([]);
  });
}

test("プロフィールアイコンからブロックしてメッセージとマッチングを除外する", async ({
  page,
}) => {
  await prisma.matchingQueue.create({
    data: { topic: "CASUAL", userId: memberId },
  });
  await login(page);

  const memberAvatar = page
    .getByRole("complementary", { name: "メンバー一覧" })
    .getByRole("button", {
      name: "E2E Memberのプロフィールを開く",
      exact: true,
    });
  await memberAvatar.click({ button: "right" });
  const blockButton = page.getByRole("menuitem", {
    name: "ブロック",
    exact: true,
  });
  await expect(blockButton).toBeVisible();
  await expect(blockButton).toBeFocused();
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    await blockButton.press(key);
    await expect(blockButton).toBeFocused();
  }
  await blockButton.press("Escape");
  await expect(blockButton).toHaveCount(0);

  await memberAvatar.click({ button: "right" });
  await expect(blockButton).toBeFocused();
  page.once("dialog", (dialog) => void dialog.accept());
  await blockButton.click();

  await expect
    .poll(() =>
      prisma.userBlock.count({
        where: { blockedId: memberId, blockerId: ownerId },
      }),
    )
    .toBe(1);
  await expect
    .poll(() =>
      prisma.friendship.count({
        where: {
          OR: [
            { friendId: memberId, userId: ownerId },
            { friendId: ownerId, userId: memberId },
          ],
        },
      }),
    )
    .toBe(0);
  await expect(
    page.getByText(`new-message-${runId}`, { exact: true }),
  ).toHaveCount(0, { timeout: 10_000 });

  await page.getByRole("link", { name: "connect" }).click();
  await page.getByRole("button", { name: "マッチング", exact: true }).click();
  const matchingForm = page.locator("form").filter({
    has: page.getByLabel("話したいこと"),
  });
  await matchingForm
    .getByRole("checkbox", {
      name: "内容を確認し、会話を始めることに同意します",
    })
    .check();
  await matchingForm
    .getByRole("button", { name: "マッチング", exact: true })
    .click();
  await expect(page.getByText("同じ話題の相手を探しています...")).toBeVisible();
  await expect
    .poll(async () => {
      const queue = await prisma.matchingQueue.findUnique({
        where: { userId: ownerId },
      });
      return queue ? (queue.matchedUserId ?? "waiting") : "missing";
    })
    .toBe("waiting");
  await expect(
    prisma.friendship.count({
      where: { friendId: memberId, userId: ownerId },
    }),
  ).resolves.toBe(0);
});
