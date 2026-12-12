# راهنمای استقرار قرارداد روی لینوکس

این پوشه قرارداد `ArbExecutor` را برای استقرار روی یک زنجیره‌ی واقعی آماده می‌کند. بدون این مرحله
حالت کاغذی هم بی‌معنا می‌شود: بدون قرارداد هیچ شبیه‌سازی‌ای وجود ندارد، و گزارش فقط ستون `upper`
(سقف قیمت) را نشان می‌دهد، نه `observed`.

> **آنچه این پوشه ندارد:** ابزار Foundry (۲۶۷ مگابایت). خودتان با یک دستور نصبش می‌کنید — §۲.
> و کلید خصوصی هم داخل پوشه نیست و نباید باشد.

> متن انگلیسی مرجع: `docs/OPERATIONS.md` §۶.۶ و §۷.۷ · نسخه‌ی ویندوز در
> `docs/fa/HELP.md` §۹ (PowerShell).

---

## ۰. در یک نگاه

```bash
# ۱. Foundry (یک‌بار)
curl -L https://foundry.paradigm.xyz | bash && source ~/.bashrc && foundryup

# ۲. پوشه را کپی کنید و داخلش بروید
cd arb-contract-deploy

# ۳. قرارداد را بسازید و تست کنید
forge build
forge test

# ۴. روی تست‌نت سپولیا مستقر کنید
export RPC_URL="https://ethereum-sepolia-rpc.publicnode.com"
export PRIVATE_KEY="0x…"
export AAVE_POOL="0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
export ROUTERS="0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D"
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY" --broadcast

# ۵. آدرس چاپ‌شده را در کانفیگ بگذارید
```

---

## ۱. پیش‌نیازها

| مورد | چرا |
|---|---|
| لینوکس (اوبونتو/دبیان) | همین راهنما |
| Foundry | برای کامپایل و استقرار |
| یک کیف پول با کمی گس | فقط برای استقرار و اجرا |
| یک endpoint RPC | عمومی برای شروع کافی است |

```bash
# ابزارهای پایه اگر نبودند
sudo apt-get update && sudo apt-get install -y curl git build-essential

# Foundry
curl -L https://foundry.paradigm.xyz | bash
source ~/.bashrc
foundryup
forge --version          # باید نسخه چاپ کند
```

> نسخه‌ی این مخزن با Foundry 1.10.0 تست شده است. اگر نسخه‌ی شما بسیار جدیدتر بود و خطای کامپایل
> داد، `foundryup -v 1.10.0` را امتحان کنید.

---

## ۲. ساختن و تست کردن (پیش از هر استقراری)

```bash
cd arb-contract-deploy
forge build
forge test
```

انتظار: **۳۴ تست گذر، ۱ رد** (تست‌های فورک بدون RPC به‌طور طراحی‌شده رد می‌شوند).

اگر می‌خواهید تست‌های فورک هم اجرا شوند (توصیه می‌شود، ولی کند است و endpoint آرشیو می‌خواهد):

```bash
export FORK_RPC_URL="https://ethereum-rpc.publicnode.com"
forge test                    # باید ۳۷ گذر باشد
```

تا وقتی این‌ها سبز نشده‌اند، استقرار نزنید.

---

## ۳. آماده کردن کلید و آدرس‌ها

```bash
# کلید را در تاریخچه‌ی شل ذخیره نکنید؛ این‌طور در فایل جدا بگذارید
export PRIVATE_KEY="0x…"          # کلید اختصاصی، نه کیف پول اصلی

# ببینید این کلید مال کدام آدرس است
cast wallet address --private-key "$PRIVATE_KEY"

# موجودی گس کافی است؟
cast balance --rpc-url "$RPC_URL" "$(cast wallet address --private-key "$PRIVATE_KEY")"
```

> **هرگز** کلید را در چت، در فایل کانفیگ، یا در تاریخچه‌ی bash نگذارید. اگر `export` را در ترمینال
> می‌زنید، در پایان نشست `unset PRIVATE_KEY` بزنید، و بدانید که در `~/.bash_history` ممکن است بماند.
> راه امن‌تر: `read -s PRIVATE_KEY` که ورودی را نشان نمی‌دهد و در تاریخچه ذخیره نمی‌کند.

```bash
read -s -p "private key: " PRIVATE_KEY; echo
export PRIVATE_KEY
```

### آدرس استخر Aave برای هر زنجیره

`Deploy.s.sol` فقط آدرس استخر را در سازنده ذخیره می‌کند، ولی برای این‌که قرارداد روی آن زنجیره
کار کند، باید آدرس درست همان زنجیره را بدهید:

| زنجیره | `AAVE_POOL` |
|---|---|
| Ethereum (1) | `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2` |
| Base (8453) | `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` |
| BNB Chain (56) | `0x6807dc923806fE8Fd134338EABCA509979a7e0cB` |
| Sepolia (11155111) | **استخر Aave ندارد.** آدرس مین‌نت را بدهید؛ قرارداد فقط ذخیره‌اش می‌کند و هرگز اجرا نمی‌شود |

> روی سپولیا هرگز نمی‌توانید آربیتراژ واقعی اجرا کنید — نه استخر Aave هست، نه عمق بازار. ارزش
> سپولیا فقط تمرین خودِ فرایند استقرار است.

### روترها (`ROUTERS`)

فهرست جداشده با کاما. برای مین‌نت:

```bash
export ROUTERS="0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D,0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F,0xE592427A0AEce92De3Edee1F18E0157C05861564,0xBA12222222228d8Ba445958a75a0704d566BF2C8,0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7"
```

برای سپولیا — چون روترهای بالا روی سپولیا وجود ندارند — از یک آدرس استفاده کنید که واقعاً کد
دارد، وگرنه مجازسازی معنا ندارد. ساده‌ترین راه: فقط روترهایی را بدهید که روی همان زنجیره هستند.

> **قاعده‌ی مهم:** روتری را که کدش را نخوانده‌اید مجاز نکنید. یک target مخرب در میانه‌ی مسیر
> می‌تواند موجودی قرارداد را خرج کند. §۵ همین را با `setRouter` نشان می‌دهد.

---

## ۴. استقرار

```bash
forge script script/Deploy.s.sol:Deploy \
  --rpc-url "$RPC_URL" \
  --private-key "$PRIVATE_KEY" \
  --broadcast
```

خروجی چیزی شبیه این است:

```
ArbExecutor deployed at 0x1234…
owner (deployer)         0xabc…
aave pool                0x8787…
router whitelisted       0x7a25…
```

آدرس `deployed at` را کپی کنید — در گام بعد لازم است.

اگر می‌خواهید قبل از خرج گس ببینید چه اتفاقی می‌افتد (بدون ارسال تراکنش):

```bash
forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY"
```

بدون `--broadcast` فقط شبیه‌سازی می‌شود.

---

## ۵. تأیید استقرار (روی زنجیره)

این گام را رد نکنید. آدرس چاپ‌شده یک ادعاست؛ اینجا بررسی می‌شود.

```bash
export EX="0x…آدرسی که چاپ شد…"
export OWNER="0x…آدرس کلید شما…"

# ۱. آیا کد واقعاً آنجاست؟
cast code "$EX" --rpc-url "$RPC_URL" | head -c 20; echo
#   اگر 0x چاپ شد، استقرار انجام نشده — برنگردید به گام قبل، اول RPC را بررسی کنید

# ۲. مالک کیست؟
cast call "$EX" "owner()(address)" --rpc-url "$RPC_URL"
#   باید آدرس خودتان باشد

# ۳. استخر Aave چیست؟
cast call "$EX" "aavePool()(address)" --rpc-url "$RPC_URL"

# ۴. آیا روترها مجاز شدند؟
cast call "$EX" "isRouter(address)(bool)" 0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D --rpc-url "$RPC_URL"
#   باید true باشد
```

اگر هر چهار مورد درست بود، قرارداد مستقر و آماده است.

### مجازکردن یک صرافی جدید بعداً

```bash
cast send "$EX" "setRouter(address,bool)" 0x…router… true \
  --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY"
cast call "$EX" "isRouter(address)(bool)" 0x…router… --rpc-url "$RPC_URL"
```

از یک کلید غیرمالک این کار **باید** رد شود؛ اگر رد نشد، چیزی جدی اشتباه است (§۷).

---

## ۶. وصل کردن قرارداد به کانفیگ (همان‌جا کار را تمام کنید)

این مهم‌ترین گام است و رایج‌ترین جایی است که مردم متوقف می‌شوند. تا وقتی `executor` و `owner` در
کانفیگ نباشند، حالت کاغذی **هیچ چیزی را شبیه‌سازی نمی‌کند** و گزارش فقط سقف قیمت را نشان می‌دهد.

```bash
cd bot
nano config/mainnet.json        # یا base.json / bsc.json
```

این دو خط را پر کنید:

```jsonc
{
  "executor": "0x…آدرس قرارداد…",
  "owner": "0x…آدرس کیف پول مالک…"
}
```

سپس تأیید کنید:

```bash
npx tsx src/verify.ts config/mainnet.json
```

انتظار: `config verified: 0 problems`.

> **نکته‌ی مهم که در تمرین کشف شد:** `verify.ts` کانفیگ را در برابر **همان زنجیره‌ای** می‌سنجد که
> `chainId` کانفیگ می‌گوید. پس اگر قرارداد را روی سپولیا مستقر کرده‌اید، آن را با `mainnet.json`
> تأیید نکنید — نتیجه `no route` و `chain did not answer` می‌شود و شما را گمراه می‌کند. برای
> سپولیا یک کانفیگ با `chainId: 11155111` بسازید.

و بعد یک شبیه‌سازی واقعی:

```bash
npx tsx src/scan.ts --config config/mainnet.json --simulate
```

اگر اینجا `InsufficientProfit` دیدید، **خوب است** — یعنی قرارداد جواب داد و گفت سودی نیست. اگر
`config has no executor/owner` دیدید، کانفیگ ذخیره نشده یا فایل دیگری را ویرایش کرده‌اید.

---

## ۷. آزمون‌های ایمنی (چند دقیقه، ارزشش را دارد)

روی همان قرارداد مستقرشده:

```bash
# ترمز اضطراری باید کار کند
cast send "$EX" "setPaused(bool)" true  --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY"
cast call "$EX" "paused()(bool)" --rpc-url "$RPC_URL"        # true
cast send "$EX" "setPaused(bool)" false --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY"

# یک کلید غیرمالک باید رد شود
cast send "$EX" "setRouter(address,bool)" 0x…router… true \
  --rpc-url "$RPC_URL" --private-key 0x…یک کلید دیگر…
#   انتظار: revert با NotOwner
```

اگر کلید غیرمالک توانست `setRouter` بزند، **همان‌جا متوقف شوید** و قرارداد را دور بیندازید.

---

## ۸. هزینه‌ها و انتظارات

| مورد | معمول |
|---|---|
| گس استقرار | ~۱ تا ۲ میلیون واحد (بستگی به تعداد روترها) |
| روی سپولیا | چند سنت گس تست‌نت؛ ۰.۰۵ ETH تست‌نت با فاصله‌ی راحت کافی است |
| روی مین‌نت | بستگی به قیمت گس آن روز دارد؛ اول سپولیا |

---

## ۹. اگر مشکلی پیش آمد

| نشانه | علت | راه‌حل |
|---|---|---|
| `forge: command not found` | Foundry نصب نیست یا `PATH` نیست | `source ~/.bashrc`، بعد `foundryup` |
| `error: failed to resolve file 'forge-std/...'` | `lib/` ناقص کپی شده | پوشه را کامل دوباره کپی کنید |
| `Failed to get EIP-1559 fees` | endpoint پاسخ نمی‌دهد | `cast block-number --rpc-url "$RPC_URL"` را امتحان کنید |
| `insufficient funds for gas` | موجودی کلید کم است | فاستت تست‌نت، یا گس مین‌نت |
| `ROUTERS is empty` | متغیر `ROUTERS` تنظیم نشده | §۳ |
| `bad address in ROUTERS` | آدرس کمتر/بیشتر از ۴۲ کاراکتر، یا بدون `0x` | آدرس را دوباره کپی کنید |
| استقرار موفق بود ولی `cast code` می‌گوید `0x` | RPC به زنجیره‌ی دیگری وصل است | `cast chain-id --rpc-url "$RPC_URL"` |
| `owner()` آدرس من نیست | با کلید دیگری مستقر شده | آدرس کلید را با `cast wallet address` بررسی کنید |
| `config verified` می‌گوید `no contract code at` | `executor` غلط یا زنجیره‌ی غلط | §۵ و §۶ |

---

## ۱۰. نتیجه‌ی تمرین واقعی (۲۰۲۶-۱۲-۱۰)
تمام دستورهای این راهنما روی یک فورک محلی از وضعیت واقعی اجرا شد، و نتیجه این بود:

| گام | نتیجه |
|---|---|
| `forge build` در پوشه‌ی مستقل | موفق، ۱۷ فایل با Solc 0.8.28 |
| `forge script --broadcast` | مستقر شد، آدرس چاپ شد |
| `cast code` | کد حاضر (۲۰,۲۴۶ کاراکتر) |
| `cast call owner()` | آدرس درست |
| `cast call aavePool()` | آدرس درست |
| `cast call isRouter()` | `true` |
| `setPaused(true)` سپس `paused()` | `true`، و برگشت به `false` |
| `setRouter` از کلید غیرمالک | رد شد با `NotOwner` |
| `scan --paper` با executor وصل‌شده | **شبیه‌سازی واقعی انجام شد** — نه خطای «no executor» |

آن اجرای آخر روی یک فورک مین‌نت با یک ناهم‌خوانی مصنوعی، این را ثبت کرد:

```
paper: 1 attempt(s), upper 0.041818959819107915 WETH, realised -0.00053865520748
```

یعنی زنجیره و قرارداد واقعاً صدا زده شدند و قرارداد جواب داد (برگشت خورد چون مالک در فورک WETH
نداشت تا حق‌الخدمت Aave را بدهد — این خطای اتصال نیست، خطای موجودی فورک است).

**درسی که از این تمرین گرفتیم:** پیش از وصل کردن `executor`، هر ردیف دفتر `unverifiable` بود و
هیچ‌چیز شبیه‌سازی نمی‌شد. پس از وصل کردن، ردیف‌ها `fill` یا `revert` واقعی می‌شوند. اگر گزارش شما
همچنان می‌گوید «could not be simulated»، یعنی گام §۶ انجام نشده یا فایل اشتباهی ویرایش شده است.

---

## ۱۱. یادداشت‌های صادقانه

- این قرارداد **حسابرسی نشده** است. فقط با پولی مستقرش کنید که تحمل باختنش را دارید.
- استقرار روی سپولیا فرایند را تمرین می‌دهد، ولی **آربیتراژ واقعی را تمرین نمی‌دهد**: سپولیا نه
  استخر Aave دارد، نه عمق بازار. برای تمرین معامله، فورک محلی (`anvil --fork-url`) ابزار درست است.
- `owner` تغییرناپذیر است. اگر با کلید اشتباه مستقر کنید، قرارداد برای همیشه بی‌فایده است و باید
  دوباره مستقر کنید.
- مسیر `sweep` / `sweepETH` برای بیرون کشیدن دارایی‌های گیرکرده است، ولی فقط مالک می‌تواند آن را
  صدا بزند — یعنی اگر کلید را از دست بدهید، دارایی هم از دست رفته است.
