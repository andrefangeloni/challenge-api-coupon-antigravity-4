# challenge-api-coupon-antigravity-4

Gemini 4 Helium (Extra High)

## Sistema de Cupons de Desconto (API REST)

API REST em **Node.js + TypeScript + Fastify + SQLite** (`node:sqlite` nativo, sem dependências nativas externas).

## Regras implementadas

- Cupom com código (normalizado para maiúsculas), tipo (`percentage` ou `fixed`), validade (`startsAt` opcional e `expiresAt` obrigatório com fuso horário ISO-8601), limite total de usos (`maxTotalUses`) e limite por usuário (`maxUsesPerUser`).
- Valores monetários sempre em **centavos inteiros**; percentuais com até 2 casas decimais (`0.01` a `100`), armazenados internamente em pontos-base (*basis points*) com arredondamento `Math.floor`.
- **Proibição de combinar cupons percentuais**: um pedido pode ter no máximo 1 cupom `percentage` (validado tanto na mesma requisição quanto em resgates separados no mesmo `orderId`). Cupons `fixed` podem ser combinados entre si e com 1 cupom `percentage`.
- **Ordem determinística**: percentual é aplicado primeiro, depois os fixos em ordem alfabética de código.
- **Total nunca negativo**: cada desconto é limitado ao saldo restante do pedido (`finalTotalCents >= 0`).
- **Segurança contra concorrência**: cada resgate executa em transação `BEGIN IMMEDIATE` no SQLite (com `WAL`, `busy_timeout = 5000`, `synchronous = FULL`), `UPDATE` condicional (`used_count < max_total_uses`) e restrições `CHECK`/`UNIQUE` no schema. Se qualquer cupom da requisição falhar, a transação sofre rollback integral.

## Requisitos

- Node.js 22.13+ ou 24+ (testado em Node `v24.22.3`).

## Como rodar

```bash
npm install
npm run dev      # desenvolvimento com hot reload
```

Ou em build de produção:

```bash
npm run build
npm start
```

Variáveis de ambiente opcionais:

- `PORT` (padrão: `3000`)
- `HOST` (padrão: `0.0.0.0`)
- `DB_PATH` (padrão: `./data/coupons.sqlite`)

## Testes

```bash
npm run typecheck
npm test
```

A suíte (`node:test`) cobre CRUD, normalização, validações, janela de validade com fuso horário, arredondamento e clamp para total nunca negativo, combinação de cupons (na mesma chamada e sequencial no mesmo pedido), rollback atômico, persistência após reinício, 20 requisições HTTP simultâneas pelo último uso, corrida pelo limite por usuário, corrida de dois percentuais no mesmo pedido e 8 processos OS simultâneos disputando o último uso no mesmo arquivo SQLite.

## Endpoints

| Método | Rota | Descrição |
| --- | --- | --- |
| `GET` | `/health` | Health check |
| `POST` | `/coupons` | Cria um cupom (`201`) |
| `GET` | `/coupons` | Lista cupons (filtro opcional `?active=true\|false`) |
| `GET` | `/coupons/:code` | Consulta um cupom |
| `PATCH` | `/coupons/:code` | Atualiza validade, limites ou `active` |
| `DELETE` | `/coupons/:code` | Remove cupom sem resgates (`204`; se já usado, retorna `409`) |
| `POST` | `/coupons/preview` | Simula cálculo de desconto sem consumir usos |
| `POST` | `/redemptions` | Resgata um ou mais cupons atomicamente (`201`) |
| `GET` | `/redemptions` | Lista resgates (filtros opcionais `orderId`, `userId`, `code`) |

### Exemplos rápidos

Criar cupom percentual (10%):

```bash
curl -X POST http://localhost:3000/coupons \
  -H 'content-type: application/json' \
  -d '{
    "code": "BEMVINDO10",
    "type": "percentage",
    "value": 10,
    "expiresAt": "2027-12-31T23:59:59Z",
    "maxTotalUses": 100,
    "maxUsesPerUser": 1
  }'
```

Criar cupom de valor fixo (R$ 15,00 = `1500` centavos):

```bash
curl -X POST http://localhost:3000/coupons \
  -H 'content-type: application/json' \
  -d '{
    "code": "FIXO15",
    "type": "fixed",
    "value": 1500,
    "expiresAt": "2027-12-31T23:59:59Z",
    "maxTotalUses": 50,
    "maxUsesPerUser": 2
  }'
```

Resgatar cupons em um pedido de R$ 100,00 (`10000` centavos):

```bash
curl -X POST http://localhost:3000/redemptions \
  -H 'content-type: application/json' \
  -d '{
    "orderId": "pedido-123",
    "userId": "usuario-456",
    "orderTotalCents": 10000,
    "codes": ["BEMVINDO10", "FIXO15"]
  }'
```
