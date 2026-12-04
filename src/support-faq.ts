/**
 * Ücretsiz destek asistanı: dış servis ve API anahtarı gerektirmez, hiçbir veri sunucudan çıkmaz.
 *
 * Kullanıcının mesajını sık sorulan sorularla anahtar kelimeye göre eşleştirir ve hazır yanıtı, hesabın güncel
 * durumuyla (bekleyen ödeme memo'su, hata veren kanal, erişim bitişi gibi) doldurarak gönderir. Eşleşme yoksa,
 * aynı yanıt ikinci kez verilecekse ya da iade/insan isteği gibi bir konu varsa talebi ekibe devreder.
 */
import type { Locale } from "./i18n.ts";
import type { SupportAnswer, SupportRequest, SupportResponder } from "./support-ai.ts";

/** Sunucunun hesap hakkında asistana verdiği yapılandırılmış bilgiler. */
export interface SupportFacts {
  billingEnabled: boolean;
  status: "unlimited" | "trial" | "active" | "expired";
  accessUntil: string | null;
  trialDays: number;
  prices: { monthly: string; yearly: string; asset: string };
  /** En yeni bekleyen ödeme talebi. */
  openInvoice: { memo: string; amount: string; due: string; received: string; asset: string; address: string } | null;
  contracts: number;
  maxContracts: number;
  maxRules: number;
  channels: number;
  maxChannels: number;
  failingChannels: { name: string; lastError: string | null }[];
  telegramBot: boolean;
  serviceHealthy: boolean;
}

type Text = Record<Locale, string>;

interface Entry {
  id: string;
  /** SSS listesinde gösterilen soru. */
  question: Text;
  /** Kelime başları (aksansız, küçük harf). Her biri 1 puan. */
  keys: string[];
  /** Tek başına konuyu belirleyen kelime başları. Her biri 2 puan. */
  strong?: string[];
  /** Kelime grupları (aksansız; her kelime, ardışık kelimelerin başıyla eşleşir). Her biri 3 puan. */
  phrases?: string[];
  answer: (L: Locale, f: SupportFacts | undefined) => string;
  /** Bu konu her zaman bir ekip üyesi gerektirir. */
  human?: (f: SupportFacts | undefined) => string | null;
}

const fmtDate = (iso: string | null) => (iso ? `${iso.replace("T", " ").slice(0, 16)} UTC` : "–");
const pick = (L: Locale, tr: string, en: string) => (L === "tr" ? tr : en);

/** Türkçe karakterleri sadeleştirir, küçük harfe çevirir, noktalamayı atar. */
export function normalize(s: string): string {
  return s
    .toLocaleLowerCase("tr")
    .replace(/[çğıöşüâîû]/g, (c) => ({ ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u", â: "a", î: "i", û: "u" })[c]!)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const ENTRIES: Entry[] = [
  {
    id: "add_contract",
    strong: ["contract", "kontrat"],
    question: { tr: "Bir contract'ı izlemeye nasıl eklerim?", en: "How do I start monitoring a contract?" },
    keys: ["contract", "kontrat", "sozlesme", "ekle", "adres", "izle", "add", "monitor", "watch", "address"],
    phrases: ["contract ekle", "add contract", "add a contract", "contract nasil"],
    answer: (L, f) =>
      pick(
        L,
        `Contract'lar sayfasında "Contract ekle"ye basın, C ile başlayan Soroban contract adresini ve bir ad girin. Başlangıç kuralları (ör. yönetici değişikliği, büyük transfer) otomatik eklenir; sonra düzenleyebilir ya da kapatabilirsiniz. Hesap başına en fazla ${f?.maxContracts ?? 25} contract eklenebilir${f ? ` (şu an ${f.contracts})` : ""}.`,
        `On the Contracts page press "Add contract", enter the Soroban contract address (it starts with C) and a name. Starter rules (such as admin change and large transfer) are added for you; you can edit or pause them later. An account can have up to ${f?.maxContracts ?? 25} contracts${f ? ` (you have ${f.contracts})` : ""}.`,
      ),
  },
  {
    id: "rules",
    strong: ["kural", "rule"],
    question: { tr: "Hangi kurallar var, nasıl ayarlarım?", en: "Which rules are there and how do I set them?" },
    keys: ["kural", "esik", "transfer", "admin", "yonetici", "upgrade", "hacim", "spike", "olay", "event", "rule", "threshold", "volume"],
    phrases: ["buyuk transfer", "large transfer", "volume spike", "admin change", "yonetici degisikligi"],
    answer: (L, f) =>
      pick(
        L,
        `Dört kural türü var: büyük transfer (belirlediğiniz tutarın üstündeki token transferleri), yönetici değişikliği (set_admin, upgrade, sahiplik devri gibi olaylar), olay izleme (adını yazdığınız her olay) ve hacim artışı (kısa sürede olağandışı sayıda olay). Contract'lar sayfasında contract'ı açıp "Kural ekle" ile ekleyebilir, mevcut kuralları düzenleyebilir ya da kapatabilirsiniz. Contract başına en fazla ${f?.maxRules ?? 20} kural olabilir.`,
        `There are four rule types: large transfer (token transfers above an amount you choose), admin change (events such as set_admin, upgrade, ownership transfer), event watch (any event names you list) and volume spike (an unusual number of events in a short time). On the Contracts page open a contract and use "Add rule", or edit and pause existing rules. Each contract can have up to ${f?.maxRules ?? 20} rules.`,
      ),
  },
  {
    id: "telegram",
    strong: ["telegram"],
    question: { tr: "Telegram bildirimlerini nasıl bağlarım?", en: "How do I connect Telegram?" },
    keys: ["telegram", "bot"],
    phrases: ["telegram bagla", "connect telegram"],
    answer: (L, f) =>
      f && !f.telegramBot
        ? pick(
            L,
            "Bu sunucuda Telegram botu henüz kurulmamış. Şimdilik Discord, Slack ya da kendi webhook adresinizi kullanabilirsiniz (Bildirimler → Kanal ekle).",
            "The Telegram bot is not set up on this server yet. For now you can use Discord, Slack or your own webhook (Notifications → Add channel).",
          )
        : pick(
            L,
            `Bildirimler sayfasında "Kanal ekle" → Telegram'ı seçin ve "Telegram'ı bağla"ya basın. Açılan Telegram sohbetinde "Başlat"a (Start) basmanız yeterli; kanal kendiliğinden eklenir. Ardından "Deneme gönder" ile mesajın geldiğini kontrol edin.`,
            `On the Notifications page choose "Add channel" → Telegram and press "Connect Telegram". In the Telegram chat that opens, press Start; the channel is added automatically. Then use "Send test" to check that the message arrives.`,
          ),
  },
  {
    id: "webhooks",
    strong: ["discord", "slack", "webhook"],
    question: { tr: "Discord, Slack ya da webhook nasıl eklenir?", en: "How do I add Discord, Slack or a webhook?" },
    keys: ["discord", "slack", "webhook", "hmac", "imza", "signature"],
    answer: (L) =>
      pick(
        L,
        `Bildirimler sayfasında "Kanal ekle"ye basıp türü seçin. Discord ve Slack için kanalınızın gelen webhook (incoming webhook) adresini yapıştırın. Kendi sisteminiz için HTTPS webhook seçin; her istek HMAC-SHA256 ile imzalanır, imza anahtarı kanal ayrıntısında görünür. Her kanal için en düşük önem derecesini seçebilir, "Deneme gönder" ile test edebilirsiniz.`,
        `On the Notifications page press "Add channel" and pick the type. For Discord and Slack, paste your channel's incoming webhook URL. For your own system pick HTTPS webhook; each request is signed with HMAC-SHA256 and the signing secret is shown in the channel details. Each channel has a minimum severity, and "Send test" checks it.`,
      ),
  },
  {
    id: "no_alerts",
    strong: ["gelmiyor", "gelmedi", "dusmedi", "ulasmiyor"],
    question: { tr: "Bildirim gelmiyor, ne yapmalıyım?", en: "I'm not receiving alerts. What should I do?" },
    keys: ["gelmiyor", "gelmedi", "dusmedi", "ulasmiyor", "calismiyor", "bildirim", "uyari", "alert", "notification", "receiving", "received", "working", "test"],
    phrases: ["bildirim gelmiyor", "uyari gelmiyor", "mesaj gelmiyor", "not receiving", "no alerts", "not working", "dont get", "don t get"],
    answer: (L, f) => {
      const lines: string[] = [];
      if (f) {
        if (!f.serviceHealthy) lines.push(pick(L, "Şu an izleme servisinde bir gecikme var; ekibimiz haberdar. Servis düzelince bekleyen uyarılar gönderilir.", "The monitoring service is currently delayed; the team is aware. Pending alerts are sent once it recovers."));
        if (f.contracts === 0) lines.push(pick(L, "Henüz izlenen bir contract'ınız yok. Önce Contract'lar sayfasından bir contract ekleyin.", "You don't monitor any contract yet. Add one on the Contracts page first."));
        if (f.channels === 0) lines.push(pick(L, "Henüz bildirim kanalınız yok. Bildirimler sayfasından Telegram, Discord, Slack ya da webhook ekleyin.", "You have no notification channel yet. Add Telegram, Discord, Slack or a webhook on the Notifications page."));
        for (const c of f.failingChannels) {
          lines.push(
            pick(
              L,
              `"${c.name}" kanalında başarısız gönderimler var${c.lastError ? ` (son hata: ${c.lastError})` : ""}. Kanal ayarlarını kontrol edip Bildirimler sayfasındaki "Yeniden dene" ile tekrar gönderebilirsiniz.`,
              `Channel "${c.name}" has failed deliveries${c.lastError ? ` (last error: ${c.lastError})` : ""}. Check its settings, then use "Retry" on the Notifications page.`,
            ),
          );
        }
        if (f.billingEnabled && f.status === "expired") lines.push(pick(L, "Deneme ya da abonelik süreniz dolduğu için izleme duraklatıldı. Abonelik sayfasından ödeme yapınca yeniden başlar.", "Monitoring is paused because your trial or plan has ended. It restarts once you pay on the Billing page."));
      }
      lines.push(
        pick(
          L,
          `Ayrıca: kanalın açık olduğunu ve en düşük önem derecesinin uyarıları kapsadığını kontrol edin; "Deneme gönder" ile kanalı test edin. Uyarılar sayfasında uyarı görünüyor ama size gelmiyorsa sorun kanaldadır; hiç uyarı yoksa contract'ta kurallarınıza uyan bir olay olmamıştır.`,
          `Also check that the channel is on and its minimum severity covers the alerts, and use "Send test". If alerts appear on the Alerts page but don't reach you, the problem is the channel; if there are no alerts, nothing on the contract matched your rules yet.`,
        ),
      );
      return lines.join("\n\n");
    },
  },
  {
    id: "pricing",
    strong: ["fiyat", "ucret", "price", "pricing", "trial", "deneme"],
    question: { tr: "Fiyatlar ve deneme süresi nedir?", en: "What are the prices and the trial?" },
    keys: ["fiyat", "ucret", "plan", "abonelik", "aylik", "yillik", "deneme", "pro", "price", "pricing", "cost", "trial", "subscription", "monthly", "yearly", "ucretsiz", "free"],
    phrases: ["ne kadar", "how much"],
    answer: (L, f) =>
      f && !f.billingEnabled
        ? pick(L, "Bu sunucuda ücretli plan yok; tüm özellikleri süre sınırı olmadan kullanabilirsiniz.", "This server has no paid plans; you can use every feature without a time limit.")
        : pick(
            L,
            `Yeni hesaplara ${f?.trialDays ?? 3} günlük ücretsiz deneme verilir. Sonrasında Aylık Pro ${f?.prices.monthly ?? "19"} ${f?.prices.asset ?? "USDC"} (30 gün), Yıllık Pro ${f?.prices.yearly ?? "190"} ${f?.prices.asset ?? "USDC"} (365 gün). Ödeme Stellar üzerinden peşin yapılır, otomatik yenilenmez.${f?.accessUntil ? ` Erişiminiz ${fmtDate(f.accessUntil)} tarihine kadar geçerli.` : ""}`,
            `New accounts get a ${f?.trialDays ?? 3}-day free trial. After that, Monthly Pro is ${f?.prices.monthly ?? "19"} ${f?.prices.asset ?? "USDC"} (30 days) and Yearly Pro ${f?.prices.yearly ?? "190"} ${f?.prices.asset ?? "USDC"} (365 days). Plans are prepaid on Stellar and do not renew automatically.${f?.accessUntil ? ` Your access is valid until ${fmtDate(f.accessUntil)}.` : ""}`,
          ),
  },
  {
    id: "how_to_pay",
    strong: ["odeme", "usdc", "memo", "payment"],
    question: { tr: "Nasıl ödeme yaparım?", en: "How do I pay?" },
    keys: ["ode", "odeme", "usdc", "memo", "cuzdan", "lobstr", "freighter", "qr", "pay", "payment", "wallet", "stellar"],
    phrases: ["nasil odeme", "nasil oderim", "how to pay", "how do i pay"],
    answer: (L, f) => {
      const base = pick(
        L,
        `Abonelik sayfasında planı seçin. Size bir tutar, ödeme adresi ve NB- ile başlayan bir memo gösterilir. Stellar cüzdanınızdan (ör. LOBSTR, Freighter) bu adrese tutarı memo ile birlikte gönderin; QR kodu okutabilir ya da "Cüzdanda aç" düğmesini kullanabilirsiniz. Memo zorunludur: ödeme hesabınıza onunla eşleşir. Ödeme genelde bir dakika içinde görülür.`,
        `On the Billing page pick a plan. You'll see an amount, a payment address and a memo starting with NB-. Send the amount to that address with the memo from your Stellar wallet (for example LOBSTR or Freighter); you can scan the QR code or use "Open in wallet". The memo is required: it is how the payment is matched to your account. Payments usually show up within a minute.`,
      );
      const inv = f?.openInvoice;
      if (!inv) return base;
      return `${base}\n\n${pick(
        L,
        `Bekleyen ödeme talebiniz: ${inv.due} ${inv.asset}, adres ${inv.address}, memo ${inv.memo}.`,
        `Your open payment request: ${inv.due} ${inv.asset} to ${inv.address} with memo ${inv.memo}.`,
      )}`;
    },
  },
  {
    id: "paid_issue",
    strong: ["odedim", "gonderdim", "paid"],
    question: { tr: "Ödeme yaptım ama hesabım açılmadı.", en: "I paid but my plan is not active." },
    keys: ["odedim", "gonderdim", "yatirdim", "unuttum", "aktif", "acilmadi", "gorunmuyor", "paid", "sent", "active", "activated"],
    phrases: ["memo yazma", "memo girme", "memoyu unut", "memo eksik", "no memo", "odeme yaptim", "odeme yaptim ama", "para gonderdim", "i paid", "i have paid", "i sent", "not active", "aktif olmadi", "memo yazmadim", "memo unuttum", "forgot the memo", "without memo", "wrong memo", "yanlis memo"],
    answer: (L, f) => {
      if (f?.status === "active") {
        return pick(L, `Ödemeniz işlenmiş görünüyor: planınız ${fmtDate(f.accessUntil)} tarihine kadar etkin. Sayfayı yenilemeniz yeterli olabilir.`, `Your payment looks applied: your plan is active until ${fmtDate(f.accessUntil)}. Refreshing the page may be enough.`);
      }
      const inv = f?.openInvoice;
      if (inv && inv.received !== "0") {
        return pick(
          L,
          `Talebinize ${inv.received} ${inv.asset} ulaştı, ${inv.due} ${inv.asset} eksik. Kalan tutarı aynı adrese (${inv.address}) aynı memo ile (${inv.memo}) gönderdiğinizde planınız açılır.`,
          `${inv.received} ${inv.asset} arrived for your request; ${inv.due} ${inv.asset} is still missing. Send the rest to the same address (${inv.address}) with the same memo (${inv.memo}) and your plan will start.`,
        );
      }
      return pick(
        L,
        "Ödemeniz henüz hesabınızla eşleşmedi; bu genelde memo eksik ya da yanlış yazıldığında olur. Ekibimiz ödemeyi bulup elle işleyecek. Hızlandırmak için işlem kimliğini (transaction hash) ya da gönderen adresinizi buraya yazabilirsiniz.",
        "Your payment hasn't been matched to your account yet; this usually happens when the memo is missing or wrong. The team will find it and apply it by hand. To speed things up, reply with the transaction hash or the address you sent from.",
      );
    },
    human: (f) => (f?.status === "active" || (f?.openInvoice && f.openInvoice.received !== "0") ? null : "Customer says they paid; no matching payment found (memo missing or wrong?)"),
  },
  {
    id: "expired",
    strong: ["doldu", "bitti", "expired"],
    question: { tr: "Süre dolunca ne olur?", en: "What happens when my plan ends?" },
    keys: ["doldu", "bitti", "sure", "erisim", "durdu", "duraklat", "expired", "ended", "access", "paused", "renew", "yenile"],
    phrases: ["sure doldu", "deneme bitti", "trial ended", "plan ended"],
    answer: (L, f) =>
      pick(
        L,
        `Süre dolunca izleme ve uyarılar duraklar, yeni contract, kural ve kanal eklenemez; verileriniz silinmez. Abonelik sayfasından ödeme yapınca izleme yeniden başlar (duraklatıldığı sürede olan olaylar geriye dönük taranmaz). Ödenen süre kalan sürenizin üstüne eklenir.${f?.accessUntil ? ` Erişiminiz ${f.status === "expired" ? "şu tarihte sona erdi" : "şu tarihe kadar geçerli"}: ${fmtDate(f.accessUntil)}.` : ""}`,
        `When your plan ends, monitoring and alerts pause and you can't add contracts, rules or channels; your data is kept. Monitoring restarts once you pay on the Billing page (events during the pause are not scanned later). Paid time is added on top of any time you have left.${f?.accessUntil ? ` Your access ${f.status === "expired" ? "ended on" : "is valid until"} ${fmtDate(f.accessUntil)}.` : ""}`,
      ),
  },
  {
    id: "refund",
    strong: ["iade", "indirim", "fatura", "refund", "discount", "invoice"],
    question: { tr: "İade, indirim ya da fatura istiyorum.", en: "I want a refund, a discount or an invoice." },
    keys: ["iade", "indirim", "fatura", "kupon", "refund", "discount", "invoice", "coupon", "chargeback"],
    phrases: ["geri odeme", "parami geri", "money back"],
    answer: (L) => pick(L, "İade, indirim ve fatura taleplerine ekibimiz bakıyor. Talebinizi ilettik; e-postayla dönüş yapacağız.", "Refunds, discounts and invoices are handled by the team. We've passed your request on and will reply by email."),
    human: () => "Refund, discount or invoice request",
  },
  {
    id: "password",
    strong: ["parola", "sifre", "password"],
    question: { tr: "Parolamı unuttum ya da değiştirmek istiyorum.", en: "I forgot or want to change my password." },
    keys: ["parola", "sifre", "unuttum", "sifirla", "password", "forgot", "reset"],
    answer: (L) =>
      pick(
        L,
        `Parolanızı değiştirmek için Ayarlar → Parola bölümünü kullanın. Unuttuysanız giriş sayfasındaki "Parolanızı mı unuttunuz?" bağlantısından e-postanıza bir sıfırlama bağlantısı gelir; bağlantı 60 dakika geçerlidir ve bir kez kullanılabilir.`,
        `To change your password use Settings → Password. If you forgot it, use "Forgot your password?" on the sign-in page; a reset link is emailed to you, valid for 60 minutes and usable once.`,
      ),
  },
  {
    id: "delete_account",
    strong: [],
    question: { tr: "Hesabımı nasıl silerim?", en: "How do I delete my account?" },
    keys: ["sil", "kapat", "delete", "remove", "close"],
    phrases: ["hesabimi sil", "hesap sil", "hesabi kapat", "delete my account", "delete account", "close my account"],
    answer: (L) =>
      pick(
        L,
        "Ayarlar sayfasının en altındaki \"Hesabı sil\" bölümünden parolanızı girerek hesabınızı silebilirsiniz. Contract'larınız, kurallarınız, kanallarınız ve uyarılarınız kalıcı olarak silinir.",
        "Use \"Delete account\" at the bottom of the Settings page and confirm with your password. Your contracts, rules, channels and alerts are deleted permanently.",
      ),
  },
  {
    id: "language",
    strong: ["dil", "language"],
    question: { tr: "Dili nasıl değiştiririm?", en: "How do I change the language?" },
    keys: ["dil", "turkce", "ingilizce", "language", "english", "turkish"],
    answer: (L) => pick(L, "Sağ üstteki dil menüsünden Türkçe ya da English seçebilirsiniz. Yeni uyarılar ve e-postalar da seçtiğiniz dilde gelir.", "Pick English or Türkçe from the language menu at the top right. New alerts and emails use the language you choose."),
  },
  {
    id: "export",
    strong: ["csv", "export"],
    question: { tr: "Uyarıları dışa aktarabilir miyim?", en: "Can I export alerts?" },
    keys: ["csv", "excel", "aktar", "indir", "rapor", "export", "download", "report"],
    answer: (L) => pick(L, "Uyarılar sayfasında filtreleri seçip \"CSV indir\"e basın; o an gördüğünüz uyarılar CSV dosyası olarak iner.", "On the Alerts page set your filters and press \"Export CSV\"; the alerts you see are downloaded as a CSV file."),
  },
  {
    id: "limits",
    strong: ["limit", "sinir"],
    question: { tr: "Kaç contract ve kanal ekleyebilirim?", en: "How many contracts and channels can I add?" },
    keys: ["limit", "sinir", "kac", "fazla", "maksimum", "many", "maximum"],
    phrases: ["kac contract", "kac kanal", "how many contracts", "how many channels"],
    answer: (L, f) =>
      pick(
        L,
        `Hesap başına en fazla ${f?.maxContracts ?? 25} contract, contract başına ${f?.maxRules ?? 20} kural ve ${f?.maxChannels ?? 10} bildirim kanalı ekleyebilirsiniz.${f ? ` Şu an ${f.contracts} contract ve ${f.channels} kanalınız var.` : ""} Daha fazlasına ihtiyacınız varsa yazın, ekibimize iletelim.`,
        `Each account can have up to ${f?.maxContracts ?? 25} contracts, ${f?.maxRules ?? 20} rules per contract and ${f?.maxChannels ?? 10} notification channels.${f ? ` You have ${f.contracts} contracts and ${f.channels} channels.` : ""} If you need more, write to us and we'll pass it to the team.`,
      ),
  },
];

const HUMAN_WORDS = ["insan", "temsilci", "yetkili", "canli destek", "biriyle", "human", "person", "real person", "agent", "representative", "sikayet", "complaint"];
const THANKS = ["tesekkur", "sagol", "sag ol", "tamam", "oldu", "cozuldu", "halloldu", "thanks", "thank you", "thx", "solved", "works now", "it works", "ok"];
const SECRET_KEY = /\bS[A-Z2-7]{55}\b/;

function phraseIn(phrase: string, tokens: string[]): boolean {
  const words = phrase.split(" ");
  for (let i = 0; i + words.length <= tokens.length; i++) if (words.every((w, j) => tokens[i + j]!.startsWith(w))) return true;
  return false;
}

function score(e: Entry, tokens: string[]): number {
  let s = 0;
  for (const p of e.phrases ?? []) if (phraseIn(p, tokens)) s += 3;
  for (const k of e.strong ?? []) if (tokens.some((t) => t.startsWith(k))) s += 2;
  for (const k of e.keys) if (tokens.some((t) => t.startsWith(k))) s += 1;
  return s;
}

/** Kelime ya da kelime grubu geçiyor mu (kısa kelimeler tam eşleşmeli). */
const has = (text: string, words: string[]) => {
  const tokens = text.split(" ");
  return words.some((w) => (w.includes(" ") || w.length >= 4 ? phraseIn(w, tokens) : tokens.includes(w)));
};

/** SSS listesi (Destek sayfasında gösterilir). Hesap bilgisi olmadan genel yanıtlar. */
export function faqList(L: Locale, facts?: SupportFacts): { id: string; question: string; answer: string }[] {
  return ENTRIES.filter((e) => e.id !== "refund" && e.id !== "paid_issue").map((e) => ({ id: e.id, question: e.question[L], answer: e.answer(L, facts) }));
}

/** En iyi eşleşen SSS kayıtları (puana göre, en fazla 2). */
export function matchFaq(message: string): { id: string; score: number }[] {
  const text = normalize(message);
  const tokens = text.split(" ").filter(Boolean);
  return ENTRIES.map((e) => ({ id: e.id, score: score(e, tokens) }))
    .filter((m) => m.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
}

export function createFaqResponder(): SupportResponder {
  return async (req: SupportRequest): Promise<SupportAnswer> => {
    const L = req.locale;
    const f = req.facts;
    const users = req.history.filter((m) => m.author === "user");
    const last = users[users.length - 1]?.body ?? "";
    const isFirst = users.length === 1;
    const text = normalize(isFirst ? `${req.subject} ${last}` : last);
    const previous = new Set(req.history.filter((m) => m.author === "ai").map((m) => m.body));
    const footer = pick(L, 'Bu yanıt işinize yaramadıysa "Bir insanla görüşmek istiyorum" düğmesine basın ya da sorununuzu biraz daha ayrıntılı yazın.', 'If this didn\'t help, press "Ask for a person" or describe the problem in a bit more detail.');
    const handOver = (reason: string, reply?: string): SupportAnswer => ({
      reply: reply ?? pick(L, "Sorunuzu destek ekibimize ilettik. Yanıt geldiğinde e-postayla haber vereceğiz.", "We've passed your question to the support team. We'll email you when they reply."),
      needsHuman: true,
      reason,
    });

    if (SECRET_KEY.test(last)) {
      return handOver(
        "Customer pasted what looks like a Stellar secret key",
        pick(
          L,
          "Mesajınızda bir Stellar gizli anahtarı (S ile başlayan) görünüyor. Bu anahtarı ele geçirilmiş sayın ve fonlarınızı hemen yeni bir hesaba taşıyın. Nöbetçi asla gizli anahtar istemez. Talebinizi ekibimize de ilettik.",
          "Your message seems to contain a Stellar secret key (starting with S). Treat that key as compromised and move your funds to a new account right away. Nöbetçi never asks for secret keys. We've also passed your ticket to the team.",
        ),
      );
    }
    if (has(text, HUMAN_WORDS)) return handOver("Customer asked for a person");
    if (!isFirst && text.split(" ").length <= 6 && has(text, THANKS)) {
      return { reply: pick(L, "Rica ederiz! Başka bir sorunuz olursa buraya yazabilirsiniz.", "You're welcome! If anything else comes up, just write here."), needsHuman: false, reason: "" };
    }

    const matches = matchFaq(isFirst ? `${req.subject} ${last}` : last);
    if (matches.length === 0) return handOver("No FAQ answer matched");
    const entries = matches.map((m) => ENTRIES.find((e) => e.id === m.id)!);
    // İki eşleşmeden ikincisi yalnızca neredeyse aynı puandaysa eklenir.
    const chosen = matches.length > 1 && matches[1]!.score >= matches[0]!.score - 1 ? entries : entries.slice(0, 1);
    const human = chosen.map((e) => e.human?.(f) ?? null).find((r) => r);
    const body = chosen.map((e) => e.answer(L, f)).join("\n\n");
    if (previous.has(body) || [...previous].some((p) => p.startsWith(body))) return handOver(`Same FAQ answer (${chosen.map((e) => e.id).join(", ")}) did not solve it`);
    if (human) return { reply: body, needsHuman: true, reason: human };
    return { reply: `${body}\n\n${footer}`, needsHuman: false, reason: "" };
  };
}
