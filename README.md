# 092 BURGERS — base de migração para Cloudflare Pages

## O que está incluído
- `index.html`: cópia recuperada do site, sem o script injetado pelo Netlify e sem textos de fluxo por WhatsApp.
- `functions/`: diretórios reservados para endpoints server-side do Cloudflare Pages.

## Estado atual — NÃO publicar como checkout pronto
O HTML recuperado tem cardápio, combos, carrinho e taxa fixa de entrega de R$ 10,00. Porém, ele ainda não cria cobranças Pix, não salva pedidos em banco e não valida pagamentos. O botão de finalizar pedido do arquivo original apenas exibe um alerta.

## Integração SyncPay a reconstruir
Credenciais usadas anteriormente no Netlify (não inserir valores no código):
- `SYNC_PAY_CLIENT_ID`
- `SYNC_PAY_CLIENT_SECRET`
- `SYNC_PAY_WEBHOOK_TOKEN` (confirmar se este é o segredo correto do contrato de webhook utilizado na conta)

O fluxo conhecido da integração anterior usava `POST /api/partner/v1/cash-in` e o evento legado `cashin.updated`. O endpoint Netlify anteriormente tentado foi `/api/webhooks/syncpay` e respondeu 404. Antes de produção, implementar e testar:
1. endpoint server-side para criar pedido e cobrança Pix;
2. persistência do pedido e do identificador SyncPay;
3. QR Code e Pix copia-e-cola no checkout;
4. webhook com validação/autenticidade conforme o contrato de webhook habilitado na conta;
5. idempotência e confirmação de valor/status consultando a transação;
6. tela/estado do pedido pago, sem liberar pedido por retorno do navegador.

## Segurança
Nunca colocar `SYNC_PAY_CLIENT_SECRET` ou segredo de webhook no HTML, JavaScript do navegador, GitHub público ou mensagens. Cadastrar esses valores como Secrets nas configurações do Cloudflare Pages/Workers.

## Publicação
Este pacote é somente a base recuperada. Não substituir ainda o site em produção até a integração Pix e o webhook estarem implementados e testados.
