import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";

const BASE_NOW = "2026-06-01T12:00:00.000Z";
const WORKER_PATH = new URL("./concurrent-worker.ts", import.meta.url).pathname;

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "cupons-api-test-"));
  return { dir, dbPath: join(dir, "coupons.sqlite") };
}

function makeClock(initialIso = BASE_NOW) {
  let current = new Date(initialIso);
  return {
    now: () => current,
    set(iso: string) {
      current = new Date(iso);
    },
  };
}

async function createCoupon(
  app: FastifyInstance,
  overrides: Record<string, unknown> = {},
) {
  const response = await app.inject({
    method: "POST",
    url: "/coupons",
    payload: {
      code: "SAVE10",
      type: "percentage",
      value: 10,
      expiresAt: "2026-12-31T23:59:59.000Z",
      maxTotalUses: 10,
      maxUsesPerUser: 2,
      ...overrides,
    },
  });
  return response;
}

describe("API de cupons de desconto", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  function setupApp(options?: { dbPath?: string; initialNow?: string }) {
    const clock = makeClock(options?.initialNow ?? BASE_NOW);
    const app = buildApp({
      dbPath: options?.dbPath ?? ":memory:",
      clock: clock.now,
    });
    cleanups.push(() => app.close());
    return { app, clock };
  }

  describe("CRUD, normalização e validações de entrada", () => {
    it("responde /health e faz CRUD completo com normalização de código", async () => {
      const { app } = setupApp();

      const health = await app.inject({ method: "GET", url: "/health" });
      assert.equal(health.statusCode, 200);
      assert.deepEqual(health.json(), { status: "ok" });

      const created = await createCoupon(app, { code: "  bem_vindo-10  " });
      assert.equal(created.statusCode, 201);
      const coupon = created.json();
      assert.equal(coupon.code, "BEM_VINDO-10");
      assert.equal(coupon.type, "percentage");
      assert.equal(coupon.value, 10);
      assert.equal(coupon.usedCount, 0);
      assert.equal(coupon.remainingUses, 10);
      assert.equal(coupon.active, true);

      // Duplicado com case diferente
      const dup = await createCoupon(app, { code: "bem_vindo-10" });
      assert.equal(dup.statusCode, 409);
      assert.equal(dup.json().error, "COUPON_ALREADY_EXISTS");

      // Busca case-insensitive
      const found = await app.inject({ method: "GET", url: "/coupons/bem_vindo-10" });
      assert.equal(found.statusCode, 200);
      assert.equal(found.json().code, "BEM_VINDO-10");

      // Atualização de status e filtro na listagem
      const patched = await app.inject({
        method: "PATCH",
        url: "/coupons/bem_vindo-10",
        payload: { active: false, maxTotalUses: 5 },
      });
      assert.equal(patched.statusCode, 200);
      assert.equal(patched.json().active, false);
      assert.equal(patched.json().maxTotalUses, 5);
      assert.equal(patched.json().remainingUses, 5);

      const onlyActive = await app.inject({ method: "GET", url: "/coupons?active=true" });
      assert.equal(onlyActive.statusCode, 200);
      assert.equal(onlyActive.json().coupons.length, 0);

      const onlyInactive = await app.inject({ method: "GET", url: "/coupons?active=false" });
      assert.equal(onlyInactive.statusCode, 200);
      assert.equal(onlyInactive.json().coupons.length, 1);

      // Cupom sem resgates pode ser excluído
      const deleted = await app.inject({ method: "DELETE", url: "/coupons/BEM_VINDO-10" });
      assert.equal(deleted.statusCode, 204);

      const notFound = await app.inject({ method: "GET", url: "/coupons/BEM_VINDO-10" });
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json().error, "COUPON_NOT_FOUND");
    });

    it("impede reduzir maxTotalUses abaixo de usedCount e impede remover cupom já usado", async () => {
      const { app } = setupApp();
      assert.equal((await createCoupon(app, { code: "USED1", maxTotalUses: 5, maxUsesPerUser: 2 })).statusCode, 201);

      const r1 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o1", userId: "u1", orderTotalCents: 1000, codes: ["USED1"] },
      });
      const r2 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o2", userId: "u2", orderTotalCents: 1000, codes: ["USED1"] },
      });
      assert.equal(r1.statusCode, 201);
      assert.equal(r2.statusCode, 201);

      const shrink = await app.inject({
        method: "PATCH",
        url: "/coupons/USED1",
        payload: { maxTotalUses: 1 },
      });
      assert.equal(shrink.statusCode, 409);
      assert.equal(shrink.json().error, "MAX_TOTAL_USES_BELOW_USED");

      const badUserLimit = await app.inject({
        method: "PATCH",
        url: "/coupons/USED1",
        payload: { maxUsesPerUser: 6 },
      });
      assert.equal(badUserLimit.statusCode, 400);
      assert.equal(badUserLimit.json().error, "INVALID_USAGE_LIMITS");

      const badWindow = await app.inject({
        method: "PATCH",
        url: "/coupons/USED1",
        payload: {
          startsAt: "2027-01-01T00:00:00Z",
          expiresAt: "2026-12-31T00:00:00Z",
        },
      });
      assert.equal(badWindow.statusCode, 400);
      assert.equal(badWindow.json().error, "INVALID_VALIDITY_WINDOW");

      const del = await app.inject({ method: "DELETE", url: "/coupons/USED1" });
      assert.equal(del.statusCode, 409);
      assert.equal(del.json().error, "COUPON_HAS_REDEMPTIONS");

      // Desativar via PATCH bloqueia novos resgates
      assert.equal(
        (await app.inject({ method: "PATCH", url: "/coupons/USED1", payload: { active: false } })).statusCode,
        200,
      );
      const afterDeactivate = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o3", userId: "u3", orderTotalCents: 1000, codes: ["USED1"] },
      });
      assert.equal(afterDeactivate.statusCode, 409);
      assert.equal(afterDeactivate.json().error, "COUPON_INACTIVE");
    });

    it("rejeita payloads inválidos com 400", async () => {
      const { app } = setupApp();

      const invalidCoupons: Array<Record<string, unknown>> = [
        { code: "ab" }, // curto
        { code: "BAD CODE!" }, // caracteres inválidos
        { type: "percentage", value: 0 },
        { type: "percentage", value: 100.01 },
        { type: "percentage", value: 10.123 }, // > 2 casas decimais
        { type: "fixed", value: 0 },
        { type: "fixed", value: -500 },
        { type: "fixed", value: 10.5 }, // não inteiro
        { maxTotalUses: 2, maxUsesPerUser: 3 },
        { expiresAt: "2026-06-01T12:00:00Z" }, // igual a now
        { expiresAt: "2026-05-01T00:00:00Z" }, // passado
        { startsAt: "2026-10-01T00:00:00Z", expiresAt: "2026-09-01T00:00:00Z" },
        { expiresAt: "2027-01-01" }, // sem fuso / formato inválido
        { extraField: true }, // campo desconhecido (strict)
      ];

      for (const payload of invalidCoupons) {
        const res = await createCoupon(app, payload);
        assert.equal(res.statusCode, 400, `Esperava 400 para payload ${JSON.stringify(payload)}, veio ${res.statusCode}`);
      }

      // Validações no resgate
      const emptyCodes = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o1", userId: "u1", orderTotalCents: 1000, codes: [] },
      });
      assert.equal(emptyCodes.statusCode, 400);

      const dupCodes = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o1", userId: "u1", orderTotalCents: 1000, codes: ["SAVE10", "save10"] },
      });
      assert.equal(dupCodes.statusCode, 400);

      const negativeOrder = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o1", userId: "u1", orderTotalCents: -1, codes: ["SAVE10"] },
      });
      assert.equal(negativeOrder.statusCode, 400);
    });
  });

  describe("Janela de validade e fusos horários", () => {
    it("respeita intervalo semiaberto [startsAt, expiresAt) com fuso horário", async () => {
      const { app, clock } = setupApp({ initialNow: "2026-06-01T12:00:00.000Z" });

      // 2026-06-01T10:00:00-03:00 === 2026-06-01T13:00:00.000Z
      const res = await createCoupon(app, {
        code: "JANELA",
        startsAt: "2026-06-01T10:00:00-03:00",
        expiresAt: "2026-06-01T11:00:00-03:00",
        maxTotalUses: 5,
        maxUsesPerUser: 5,
      });
      assert.equal(res.statusCode, 201);

      // Antes de startsAt
      const before = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-before", userId: "u1", orderTotalCents: 1000, codes: ["JANELA"] },
      });
      assert.equal(before.statusCode, 409);
      assert.equal(before.json().error, "COUPON_NOT_YET_VALID");

      // Exatamente em startsAt -> permitido
      clock.set("2026-06-01T13:00:00.000Z");
      const atStart = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-start", userId: "u1", orderTotalCents: 1000, codes: ["JANELA"] },
      });
      assert.equal(atStart.statusCode, 201);

      // 1ms antes de expiresAt -> permitido
      clock.set("2026-06-01T13:59:59.999Z");
      const justBeforeEnd = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-end-1", userId: "u1", orderTotalCents: 1000, codes: ["JANELA"] },
      });
      assert.equal(justBeforeEnd.statusCode, 201);

      // Exatamente em expiresAt -> expirado
      clock.set("2026-06-01T14:00:00.000Z");
      const atEnd = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-end", userId: "u1", orderTotalCents: 1000, codes: ["JANELA"] },
      });
      assert.equal(atEnd.statusCode, 409);
      assert.equal(atEnd.json().error, "COUPON_EXPIRED");
    });
  });

  describe("Cálculo de desconto e total nunca negativo", () => {
    it("limita desconto ao saldo do pedido (fixo maior que total, 100%, múltiplos fixos, total zero)", async () => {
      const { app } = setupApp();
      await createCoupon(app, { code: "FIX2000", type: "fixed", value: 2000, maxUsesPerUser: 10 });
      await createCoupon(app, { code: "FIX1500", type: "fixed", value: 1500, maxUsesPerUser: 10 });
      await createCoupon(app, { code: "PCT100", type: "percentage", value: 100, maxUsesPerUser: 10 });
      await createCoupon(app, { code: "PCT125", type: "percentage", value: 12.5, maxUsesPerUser: 10 });
      await createCoupon(app, { code: "PCT115", type: "percentage", value: 1.15, maxUsesPerUser: 10 });

      // Fixo maior que total
      const overFixed = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-over", userId: "u1", orderTotalCents: 1000, codes: ["FIX2000"] },
      });
      assert.equal(overFixed.statusCode, 201);
      assert.equal(overFixed.json().discountCents, 1000);
      assert.equal(overFixed.json().finalTotalCents, 0);

      // Percentual de 100%
      const fullPct = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-full", userId: "u1", orderTotalCents: 9999, codes: ["PCT100"] },
      });
      assert.equal(fullPct.statusCode, 201);
      assert.equal(fullPct.json().discountCents, 9999);
      assert.equal(fullPct.json().finalTotalCents, 0);

      // Múltiplos fixos excedendo total
      const multiFixed = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: {
          orderId: "o-multi-fix",
          userId: "u1",
          orderTotalCents: 2500,
          codes: ["FIX2000", "FIX1500"],
        },
      });
      assert.equal(multiFixed.statusCode, 201);
      assert.equal(multiFixed.json().discountCents, 2500);
      assert.equal(multiFixed.json().finalTotalCents, 0);
      // Ordem alfabética: FIX1500 (1500) depois FIX2000 (limitado a 1000)
      assert.deepEqual(
        multiFixed.json().appliedCoupons.map((c: { code: string; discountCents: number }) => [c.code, c.discountCents]),
        [
          ["FIX1500", 1500],
          ["FIX2000", 1000],
        ],
      );

      // Percentual com casas decimais sem erro de ponto flutuante (1.15% de 10000 = 115)
      const exactBps = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-bps", userId: "u1", orderTotalCents: 10000, codes: ["PCT115"] },
      });
      assert.equal(exactBps.statusCode, 201);
      assert.equal(exactBps.json().discountCents, 115);
      assert.equal(exactBps.json().finalTotalCents, 9885);

      // Pedido com total zero
      const zeroOrder = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-zero", userId: "u1", orderTotalCents: 0, codes: ["PCT125"] },
      });
      assert.equal(zeroOrder.statusCode, 201);
      assert.equal(zeroOrder.json().discountCents, 0);
      assert.equal(zeroOrder.json().finalTotalCents, 0);

      // Arredondamento conservador (floor): 12.5% de 105 = 13.125 -> 13
      const floorRounding = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-floor", userId: "u1", orderTotalCents: 105, codes: ["PCT125"] },
      });
      assert.equal(floorRounding.statusCode, 201);
      assert.equal(floorRounding.json().discountCents, 13);
      assert.equal(floorRounding.json().finalTotalCents, 92);
    });

    it("aplica percentual antes de fixo independentemente da ordem enviada", async () => {
      const { app } = setupApp();
      await createCoupon(app, { code: "PCT10", type: "percentage", value: 10, maxUsesPerUser: 5 });
      await createCoupon(app, { code: "FIX500", type: "fixed", value: 500, maxUsesPerUser: 5 });

      const first = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o1", userId: "u1", orderTotalCents: 10000, codes: ["FIX500", "PCT10"] },
      });
      const second = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o2", userId: "u2", orderTotalCents: 10000, codes: ["PCT10", "FIX500"] },
      });

      assert.equal(first.statusCode, 201);
      assert.equal(second.statusCode, 201);
      assert.equal(first.json().discountCents, 1500);
      assert.equal(first.json().finalTotalCents, 8500);
      assert.deepEqual(first.json().appliedCoupons, second.json().appliedCoupons);
    });
  });

  describe("Regras de combinação, limites e atomicidade", () => {
    it("proíbe combinar dois cupons percentuais na mesma requisição e no mesmo pedido", async () => {
      const { app } = setupApp();
      await createCoupon(app, { code: "PCT10", type: "percentage", value: 10 });
      await createCoupon(app, { code: "PCT20", type: "percentage", value: 20 });
      await createCoupon(app, { code: "FIX500", type: "fixed", value: 500 });

      // Mesma requisição: 2 percentuais -> 409 e nenhum uso consumido
      const both = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-both", userId: "u1", orderTotalCents: 10000, codes: ["PCT10", "PCT20"] },
      });
      assert.equal(both.statusCode, 409);
      assert.equal(both.json().error, "PERCENTAGE_COUPON_NOT_COMBINABLE");
      assert.equal((await app.inject({ method: "GET", url: "/coupons/PCT10" })).json().usedCount, 0);
      assert.equal((await app.inject({ method: "GET", url: "/coupons/PCT20" })).json().usedCount, 0);

      // Requisições separadas no mesmo pedido: PCT10 depois FIX500 (permitido) depois PCT20 (bloqueado)
      const r1 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u1", orderTotalCents: 10000, codes: ["PCT10"] },
      });
      assert.equal(r1.statusCode, 201);
      assert.equal(r1.json().discountCents, 1000);
      assert.equal(r1.json().finalTotalCents, 9000);

      // Reaplicar mesmo cupom no mesmo pedido -> 409 específico
      const sameCoupon = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u1", orderTotalCents: 10000, codes: ["PCT10"] },
      });
      assert.equal(sameCoupon.statusCode, 409);
      assert.equal(sameCoupon.json().error, "COUPON_ALREADY_APPLIED_TO_ORDER");

      // Divergência de total ou usuário no mesmo pedido -> 409
      const wrongTotal = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u1", orderTotalCents: 50000, codes: ["FIX500"] },
      });
      assert.equal(wrongTotal.statusCode, 409);
      assert.equal(wrongTotal.json().error, "ORDER_TOTAL_MISMATCH");

      const wrongUser = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u-other", orderTotalCents: 10000, codes: ["FIX500"] },
      });
      assert.equal(wrongUser.statusCode, 409);
      assert.equal(wrongUser.json().error, "ORDER_USER_MISMATCH");

      // Percentual + fixo em chamadas separadas -> permitido
      const r2 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u1", orderTotalCents: 10000, codes: ["FIX500"] },
      });
      assert.equal(r2.statusCode, 201);
      assert.equal(r2.json().previousDiscountCents, 1000);
      assert.equal(r2.json().discountCents, 500);
      assert.equal(r2.json().totalDiscountCents, 1500);
      assert.equal(r2.json().finalTotalCents, 8500);

      // Segundo percentual no mesmo pedido -> bloqueado
      const r3 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-seq", userId: "u1", orderTotalCents: 10000, codes: ["PCT20"] },
      });
      assert.equal(r3.statusCode, 409);
      assert.equal(r3.json().error, "PERCENTAGE_COUPON_NOT_COMBINABLE");
      assert.equal((await app.inject({ method: "GET", url: "/coupons/PCT20" })).json().usedCount, 0);

      // Ordem inversa: FIX500 primeiro, depois PCT20 no mesmo pedido -> permitido
      const rev1 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-rev", userId: "u2", orderTotalCents: 10000, codes: ["FIX500"] },
      });
      assert.equal(rev1.statusCode, 201);
      const rev2 = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-rev", userId: "u2", orderTotalCents: 10000, codes: ["PCT20"] },
      });
      assert.equal(rev2.statusCode, 201);
      // 20% sobre saldo restante de 9500 = 1900; total desconto = 2400
      assert.equal(rev2.json().discountCents, 1900);
      assert.equal(rev2.json().totalDiscountCents, 2400);
      assert.equal(rev2.json().finalTotalCents, 7600);
    });

    it("aplica limites por usuário e total e faz rollback atômico em falha parcial", async () => {
      const { app, clock } = setupApp();
      await createCoupon(app, { code: "LIMITE", maxTotalUses: 2, maxUsesPerUser: 1 });
      await createCoupon(app, {
        code: "EXPIROU",
        type: "fixed",
        value: 300,
        expiresAt: "2026-06-02T00:00:00.000Z",
      });

      // Preview não consome usos
      const preview = await app.inject({
        method: "POST",
        url: "/coupons/preview",
        payload: { userId: "u1", orderTotalCents: 5000, codes: ["LIMITE"] },
      });
      assert.equal(preview.statusCode, 200);
      assert.equal(preview.json().discountCents, 500);
      assert.equal((await app.inject({ method: "GET", url: "/coupons/LIMITE" })).json().usedCount, 0);

      // Avança relógio para expirar EXPIROU e tenta resgatar LIMITE + EXPIROU
      clock.set("2026-06-03T00:00:00.000Z");
      const atomicFail = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o-atomic", userId: "u1", orderTotalCents: 5000, codes: ["LIMITE", "EXPIROU"] },
      });
      assert.equal(atomicFail.statusCode, 409);
      assert.equal(atomicFail.json().error, "COUPON_EXPIRED");
      assert.equal((await app.inject({ method: "GET", url: "/coupons/LIMITE" })).json().usedCount, 0);
      assert.equal(
        (await app.inject({ method: "GET", url: "/redemptions?orderId=o-atomic" })).json().redemptions.length,
        0,
      );

      // u1 usa LIMITE uma vez (ok) e tenta segunda vez (bloqueado por limite por usuário)
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/redemptions",
            payload: { orderId: "o1", userId: "u1", orderTotalCents: 1000, codes: ["LIMITE"] },
          })
        ).statusCode,
        201,
      );
      const userLimit = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o2", userId: "u1", orderTotalCents: 1000, codes: ["LIMITE"] },
      });
      assert.equal(userLimit.statusCode, 409);
      assert.equal(userLimit.json().error, "USER_USAGE_LIMIT_REACHED");

      // u2 ainda consegue usar o segundo e último uso
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/redemptions",
            payload: { orderId: "o3", userId: "u2", orderTotalCents: 1000, codes: ["LIMITE"] },
          })
        ).statusCode,
        201,
      );

      // u3 recebe limite total atingido
      const totalLimit = await app.inject({
        method: "POST",
        url: "/redemptions",
        payload: { orderId: "o4", userId: "u3", orderTotalCents: 1000, codes: ["LIMITE"] },
      });
      assert.equal(totalLimit.statusCode, 409);
      assert.equal(totalLimit.json().error, "COUPON_USAGE_LIMIT_REACHED");

      // Consulta de histórico
      const listByCode = await app.inject({ method: "GET", url: "/redemptions?code=limite" });
      assert.equal(listByCode.statusCode, 200);
      assert.equal(listByCode.json().redemptions.length, 2);
    });
  });

  describe("Persistência em SQLite", () => {
    it("persiste cupons e resgates após reiniciar a aplicação", async () => {
      const { dir, dbPath } = createTempDbPath();
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const app1 = buildApp({ dbPath, clock: () => new Date(BASE_NOW) });
      assert.equal((await createCoupon(app1, { code: "PERSIST", maxTotalUses: 2, maxUsesPerUser: 1 })).statusCode, 201);
      assert.equal(
        (
          await app1.inject({
            method: "POST",
            url: "/redemptions",
            payload: { orderId: "op1", userId: "u1", orderTotalCents: 4000, codes: ["PERSIST"] },
          })
        ).statusCode,
        201,
      );
      await app1.close();

      const app2 = buildApp({ dbPath, clock: () => new Date(BASE_NOW) });
      cleanups.push(() => app2.close());

      const coupon = (await app2.inject({ method: "GET", url: "/coupons/PERSIST" })).json();
      assert.equal(coupon.usedCount, 1);
      assert.equal(coupon.remainingUses, 1);

      const history = (await app2.inject({ method: "GET", url: "/redemptions?orderId=op1" })).json();
      assert.equal(history.redemptions.length, 1);
      assert.equal(history.redemptions[0].discountCents, 400);
    });
  });

  describe("Concorrência", () => {
    it("permite apenas um vencedor em 20 requisições HTTP simultâneas pelo último uso disponível", async () => {
      const { dir, dbPath } = createTempDbPath();
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const { app } = setupApp({ dbPath });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const { port } = app.server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      // maxTotalUses = 2; consome 1 para deixar exatamente 1 uso restante
      assert.equal((await createCoupon(app, { code: "ULTIMO", maxTotalUses: 2, maxUsesPerUser: 1 })).statusCode, 201);
      assert.equal(
        (
          await fetch(`${baseUrl}/redemptions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              orderId: "warmup-order",
              userId: "warmup-user",
              orderTotalCents: 5000,
              codes: ["ULTIMO"],
            }),
          })
        ).status,
        201,
      );

      const responses = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          fetch(`${baseUrl}/redemptions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              orderId: `race-order-${i}`,
              userId: `race-user-${i}`,
              orderTotalCents: 5000,
              codes: ["ULTIMO"],
            }),
          }).then(async (res) => ({ status: res.status, body: await res.json() })),
        ),
      );

      const winners = responses.filter((r) => r.status === 201);
      const conflicts = responses.filter((r) => r.status === 409);
      assert.equal(winners.length, 1);
      assert.equal(conflicts.length, 19);
      for (const conflict of conflicts) {
        assert.equal(conflict.body.error, "COUPON_USAGE_LIMIT_REACHED");
      }

      const finalCoupon = (await app.inject({ method: "GET", url: "/coupons/ULTIMO" })).json();
      assert.equal(finalCoupon.usedCount, 2);
      assert.equal(finalCoupon.remainingUses, 0);

      const redemptions = (await app.inject({ method: "GET", url: "/redemptions?code=ULTIMO" })).json();
      assert.equal(redemptions.redemptions.length, 2);
    });

    it("impõe limite por usuário e proibição de dois percentuais sob requisições simultâneas", async () => {
      const { app } = setupApp();
      await createCoupon(app, { code: "PERUSER", maxTotalUses: 10, maxUsesPerUser: 1 });
      await createCoupon(app, { code: "RACE_P1", type: "percentage", value: 10 });
      await createCoupon(app, { code: "RACE_P2", type: "percentage", value: 20 });

      const userRace = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          app.inject({
            method: "POST",
            url: "/redemptions",
            payload: { orderId: `uo-${i}`, userId: "same-user", orderTotalCents: 5000, codes: ["PERUSER"] },
          }),
        ),
      );
      assert.equal(userRace.filter((r) => r.statusCode === 201).length, 1);
      const userConflicts = userRace.filter((r) => r.statusCode === 409);
      assert.equal(userConflicts.length, 9);
      for (const c of userConflicts) {
        assert.equal(c.json().error, "USER_USAGE_LIMIT_REACHED");
      }

      const pctRace = await Promise.all([
        app.inject({
          method: "POST",
          url: "/redemptions",
          payload: { orderId: "shared-order", userId: "u1", orderTotalCents: 5000, codes: ["RACE_P1"] },
        }),
        app.inject({
          method: "POST",
          url: "/redemptions",
          payload: { orderId: "shared-order", userId: "u1", orderTotalCents: 5000, codes: ["RACE_P2"] },
        }),
      ]);
      assert.equal(pctRace.filter((r) => r.statusCode === 201).length, 1);
      const pctConflict = pctRace.find((r) => r.statusCode === 409);
      assert.equal(pctConflict?.json().error, "PERCENTAGE_COUPON_NOT_COMBINABLE");
    });

    it("permite apenas um vencedor entre 8 processos OS disputando o último uso no mesmo arquivo SQLite", async () => {
      const { dir, dbPath } = createTempDbPath();
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const { app } = setupApp({ dbPath });
      assert.equal((await createCoupon(app, { code: "MULTI_PROC", maxTotalUses: 1, maxUsesPerUser: 1 })).statusCode, 201);

      const workerCount = 8;
      const workers = Array.from({ length: workerCount }, (_, i) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            WORKER_PATH,
            dbPath,
            "MULTI_PROC",
            `proc-order-${i}`,
            `proc-user-${i}`,
            "5000",
            BASE_NOW,
          ],
          { stdio: ["pipe", "pipe", "pipe"] },
        );

        let stdout = "";
        let stderr = "";
        let resolveReady!: () => void;
        const ready = new Promise<void>((resolve, reject) => {
          resolveReady = resolve;
          child.once("error", reject);
        });

        const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          child.stdout.on("data", (chunk) => {
            stdout += String(chunk);
            if (stdout.includes("READY\n")) {
              resolveReady();
            }
          });
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, stdout, stderr }));
        });

        return { child, ready, done };
      });

      // Aguarda todos os processos estarem prontos e libera simultaneamente
      await Promise.all(workers.map((w) => w.ready));
      for (const w of workers) {
        w.child.stdin.write("GO\n");
        w.child.stdin.end();
      }

      const results = await Promise.all(workers.map((w) => w.done));
      const parsed = results.map((r) => {
        assert.equal(r.code, 0, `Worker falhou com stderr: ${r.stderr}`);
        const lines = r.stdout.trim().split("\n");
        const jsonLine = lines[lines.length - 1];
        assert.ok(jsonLine, `Saída inesperada do worker: ${r.stdout}`);
        return JSON.parse(jsonLine) as { ok: boolean; errorCode?: string; message?: string };
      });

      const winners = parsed.filter((p) => p.ok);
      const losers = parsed.filter((p) => !p.ok);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, workerCount - 1);
      for (const loser of losers) {
        assert.equal(loser.errorCode, "COUPON_USAGE_LIMIT_REACHED", `Erro inesperado: ${JSON.stringify(loser)}`);
      }

      const finalCoupon = (await app.inject({ method: "GET", url: "/coupons/MULTI_PROC" })).json();
      assert.equal(finalCoupon.usedCount, 1);
      assert.equal(finalCoupon.remainingUses, 0);

      const redemptions = (await app.inject({ method: "GET", url: "/redemptions?code=MULTI_PROC" })).json();
      assert.equal(redemptions.redemptions.length, 1);
    });
  });
});
