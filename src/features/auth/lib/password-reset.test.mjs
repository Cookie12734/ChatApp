import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";

import * as credentialPolicy from "./credential-policy.ts";
import * as emailNormalization from "./email-normalization.ts";

const require = createRequire(import.meta.url);
const { outputText } = ts.transpileModule(
  readFileSync(new URL("./password-reset.ts", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  },
);

function fixture(t) {
  const email = "person@example.invalid";
  const user = {
    id: "test-user",
    emailVerified: new Date(),
    passwordHash: "old",
  };
  let record;
  let linkToken;
  const db = {
    verificationToken: {
      create: async ({ data }) => {
        record = data;
      },
      findUnique: async ({ where }) =>
        record?.token === where.token ? record : null,
      deleteMany: async ({ where }) => {
        if (!record || (where.token && where.token !== record.token))
          return { count: 0 };
        if (where.expires?.gt && record.expires <= where.expires.gt)
          return { count: 0 };
        record = undefined;
        return { count: 1 };
      },
    },
    user: { updateMany: t.mock.fn(async () => ({ count: 1 })) },
    session: { deleteMany: t.mock.fn(async () => ({ count: 0 })) },
    pushSubscription: { deleteMany: t.mock.fn(async () => ({ count: 0 })) },
    $transaction: (operation) =>
      typeof operation === "function" ? operation(db) : Promise.all(operation),
  };
  const dependencies = {
    "node:crypto": require("node:crypto"),
    "~/features/auth/lib/credential-policy": credentialPolicy,
    "~/features/auth/lib/email-normalization": emailNormalization,
    "~/features/auth/lib/email-user": {
      findUserByNormalizedEmail: async (address) => {
        assert.equal(address, email);
        return { user, isAmbiguous: false };
      },
    },
    "~/features/auth/lib/email": {
      sendPasswordResetEmail: async (address, token) => {
        assert.equal(address, email);
        linkToken = token;
      },
    },
    "~/server/db": { db },
  };
  const api = {};
  new Function("require", "exports", outputText)((name) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, api);
  return {
    api,
    db,
    email,
    user,
    get record() {
      return record;
    },
    get linkToken() {
      return linkToken;
    },
  };
}

test("a normal password reset emails the one-use link and stores only its verifier", async (t) => {
  const f = fixture(t);
  await f.api.createAndSendPasswordResetToken(f.email);
  assert.match(f.linkToken, /^[0-9a-f]{64}$/);
  assert.equal(
    f.record.token,
    "reset-sha256:" + createHash("sha256").update(f.linkToken).digest("hex"),
  );
  assert.equal(f.record.identifier, "password-reset:" + f.email);
  assert.equal(await f.api.getPasswordResetTokenStatus(f.linkToken), "valid");
  assert.deepEqual(
    await f.api.consumePasswordResetToken(f.linkToken, "new-hash"),
    { success: true },
  );
  assert.equal(f.record, undefined);
  assert.equal(await f.api.getPasswordResetTokenStatus(f.linkToken), "invalid");
  assert.deepEqual(f.db.user.updateMany.mock.calls[0].arguments[0], {
    where: { emailVerified: { not: null }, id: f.user.id },
    data: { passwordHash: "new-hash", sessionVersion: { increment: 1 } },
  });
  for (const store of [f.db.session, f.db.pushSubscription]) {
    assert.deepEqual(store.deleteMany.mock.calls[0].arguments[0], {
      where: { userId: f.user.id },
    });
  }
});

test("expired email links are removed by verifier without updating an account", async (t) => {
  const f = fixture(t);
  await f.api.createAndSendPasswordResetToken(f.email);
  f.record.expires = new Date(0);
  assert.equal(await f.api.getPasswordResetTokenStatus(f.linkToken), "expired");
  assert.equal(f.record, undefined);
  assert.equal(f.db.user.updateMany.mock.callCount(), 0);
});
