"use strict";

/*
 * Legal pages: terms of service, privacy policy (KVKK / GDPR) and refund policy.
 * Each page is a function of the operator details from /api/meta, so the texts name the real operator.
 * These texts are a careful starting point, not legal advice: have them reviewed before launch.
 */
(() => {
  const UPDATED = "2026-12-04";

  /** o = { name, email, address, country, trialDays, monthly, yearly, asset, contactUrl } */
  const en = {
    updated: (d) => `Last updated: ${d}`,
    terms: (o) => ({
      title: "Terms of service",
      sections: [
        {
          h: "1. Who we are",
          p: [
            `Nöbetçi ("the service") is operated by ${o.name}${o.address ? `, ${o.address}` : ""}, ${o.country} ("we", "us"). You can reach us through ${o.contact}.`,
            "By creating an account or using the service you agree to these terms. If you use the service on behalf of an organisation, you confirm that you may bind it to these terms.",
          ],
        },
        {
          h: "2. What the service does",
          p: [
            "Nöbetçi reads public data from the Stellar network about the Soroban contracts you add, checks it against the rules you set, and sends alerts to the channels you choose (email, Telegram, Slack, Discord or webhooks).",
            "The service only reads public network data. It never asks for, stores or uses your secret keys, and it cannot sign, stop or reverse transactions.",
          ],
        },
        {
          h: "3. No guarantee of detection",
          p: [
            "Monitoring depends on third parties such as Horizon and Soroban RPC providers, messaging platforms and email providers. Alerts can be delayed, missed or duplicated. The service is a tool to help you notice events sooner; it is not a guarantee that every event will be detected or delivered, and it is not a replacement for audits, key management or your own security procedures.",
            "Nothing in the service is financial, investment, legal or security advice.",
          ],
        },
        {
          h: "4. Your account",
          p: [
            "You must give a valid email address, keep your password secret and tell us without delay if you believe your account has been accessed by someone else. You are responsible for activity under your account.",
            "You must be at least 18 years old, or the age of majority where you live, to create an account.",
          ],
        },
        {
          h: "5. Trial, plans and payment",
          p: [
            `New accounts get a free trial of ${o.trialDays} days. After that, the service continues only with a paid plan: monthly (${o.monthly} ${o.asset}) or yearly (${o.yearly} ${o.asset}). Prices may change; a change never affects a period you have already paid for.`,
            `Payment is made in ${o.asset} on the Stellar network to the address and with the memo shown on your invoice. A plan starts when the full amount for an invoice has arrived. You are responsible for sending the correct amount, asset and memo; network fees are yours. Plans do not renew automatically.`,
            "Refunds are covered by the refund policy, which forms part of these terms.",
          ],
        },
        {
          h: "6. Acceptable use",
          p: [
            "You may not use the service to break the law, to monitor contracts for the purpose of attacking them or their users, to send unsolicited messages through notification channels, to overload or probe the service, or to get around plan limits. We may suspend accounts that do so.",
          ],
        },
        {
          h: "7. Availability and changes",
          p: [
            "We work to keep the service running but do not promise uninterrupted availability. We may change or discontinue features. If we discontinue the service as a whole, we will tell you at least 30 days in advance and refund the unused part of any paid period.",
          ],
        },
        {
          h: "8. Liability",
          p: [
            "To the extent the law allows, we are not liable for indirect or consequential loss, including loss of funds, assets, profit or data, arising from missed, late or incorrect alerts or from events on the Stellar network. Our total liability for any claim is limited to the amount you paid us in the 12 months before the claim. Nothing in these terms limits liability that cannot be limited by law, including your rights as a consumer.",
          ],
        },
        {
          h: "9. Ending your account",
          p: [
            "You can delete your account at any time from Settings; your data is then removed as described in the privacy policy. We may close or suspend an account that breaks these terms, and will tell you why unless the law prevents it.",
          ],
        },
        {
          h: "10. Changes to these terms and governing law",
          p: [
            "If we change these terms in a way that matters, we will tell you by email or in the app before the change takes effect. Continuing to use the service after that means you accept the new terms.",
            `These terms are governed by the laws of ${o.country}. Mandatory consumer protection rules of the country where you live still apply to you.`,
          ],
        },
      ],
    }),
    privacy: (o) => ({
      title: "Privacy policy",
      sections: [
        {
          h: "1. Data controller",
          p: [
            `${o.name}${o.address ? `, ${o.address}` : ""}, ${o.country} is the data controller for personal data processed through Nöbetçi. Contact: ${o.contact}.`,
            "This policy is written to meet the Turkish Personal Data Protection Law No. 6698 (KVKK) and, for users in the European Economic Area, the GDPR.",
          ],
        },
        {
          h: "2. What we collect",
          p: [
            "Account data: your name, email address, a hash of your password (never the password itself), language preference and account dates.",
            "Service data: the contract addresses, rules and notification channels you set up (including chat IDs, webhook URLs and email addresses you enter), and the alerts and delivery records the service creates.",
            "Billing data: invoices, the Stellar addresses and transaction hashes of payments. Payments on Stellar are public by nature.",
            "Support data: tickets, contact form messages and replies.",
            "Technical data: your IP address and browser information in short-lived security logs and rate limits, and a session cookie that keeps you signed in. We do not use advertising or tracking cookies.",
          ],
        },
        {
          h: "3. Why we use it and on what legal basis",
          p: [
            "To provide the service you signed up for — monitoring, alerts, billing and support (performance of a contract; KVKK art. 5/2-c).",
            "To keep the service and accounts secure, prevent abuse and keep records we are required to keep (legitimate interest and legal obligation; KVKK art. 5/2-ç and 5/2-f).",
            "To send you service emails such as verification, password reset, payment receipts and important changes. We do not send marketing emails without your separate consent.",
          ],
        },
        {
          h: "4. Who we share it with",
          p: [
            "We do not sell personal data. We share it only with providers we need to run the service: our hosting provider, our email delivery provider, and the messaging platforms you choose for alerts (for example Telegram, Slack or Discord), which receive the alert text you asked us to send.",
            "If the optional AI support assistant is turned on, the text of your support ticket and a short summary of your account (plan, number of contracts and channels — never secret keys or passwords) are sent to Anthropic to draft a reply. The built-in FAQ assistant does not send data anywhere.",
            "Some of these providers may store data outside Türkiye. Where KVKK art. 9 or the GDPR requires it, such transfers rely on your explicit consent or on appropriate safeguards.",
          ],
        },
        {
          h: "5. How long we keep it",
          p: [
            "Account and service data are kept while your account exists. When you delete your account, your contracts, rules, channels, alerts, tickets and sessions are deleted immediately. Billing records are kept for as long as tax and accounting law requires (in Türkiye, generally 10 years) and are then deleted. Backups are overwritten within 30 days.",
          ],
        },
        {
          h: "6. Your rights",
          p: [
            "Under KVKK art. 11 and the GDPR you may ask whether we process your data, get a copy of it, have it corrected or deleted, object to processing, and ask which third parties received it. You can export your alerts and delete your account yourself in the app.",
            `To make any other request, write to us through ${o.contact}. We answer within 30 days. You may also complain to the Turkish Personal Data Protection Authority (KVKK) or to your local data protection authority.`,
          ],
        },
        {
          h: "7. Security",
          p: [
            "Passwords are stored with a slow, salted hash; sessions use secure, HTTP-only cookies; access to production data is limited to the operator. No method is perfectly secure, and we will tell you without undue delay if a breach affects your data.",
          ],
        },
        {
          h: "8. Changes",
          p: ["We will post any change to this policy on this page and tell you by email if the change is significant."],
        },
      ],
    }),
    refunds: (o) => ({
      title: "Refund policy",
      sections: [
        {
          h: "1. Free trial first",
          p: [`Every account starts with a free trial of ${o.trialDays} days with no payment details required, so you can check the service before paying.`],
        },
        {
          h: "2. When we refund",
          p: [
            "Payments for a plan are generally non-refundable once the plan has started. We do refund, in the same asset to the address the payment came from:",
            "• a duplicate payment or an amount sent above the invoice total;",
            "• a payment we could not match to an invoice (for example a missing memo), if you contact us and we can confirm it is yours;",
            "• the unused part of a paid period if we discontinue the service or cannot provide it for a long period because of a fault on our side;",
            "• any other case where the law requires a refund.",
          ],
        },
        {
          h: "3. How to ask",
          p: [
            `Write to us through ${o.contact} or open a support ticket within 14 days of the payment, with the transaction hash. We answer within 5 business days. Refunds are sent on the Stellar network; network fees are deducted from the amount.`,
          ],
        },
        {
          h: "4. Consumers",
          p: [
            "If you are a consumer, nothing in this policy limits your statutory rights. Because the service starts as soon as payment arrives and you asked for it to start, the right of withdrawal for digital services may end at that point where the law allows.",
          ],
        },
      ],
    }),
  };

  const tr = {
    updated: (d) => `Son güncelleme: ${d}`,
    terms: (o) => ({
      title: "Kullanım şartları",
      sections: [
        {
          h: "1. Biz kimiz",
          p: [
            `Nöbetçi ("hizmet"), ${o.name}${o.address ? `, ${o.address}` : ""}, ${o.country} ("biz") tarafından sunulur. Bize ${o.contact} üzerinden ulaşabilirsiniz.`,
            "Hesap oluşturarak veya hizmeti kullanarak bu şartları kabul etmiş olursunuz. Hizmeti bir kurum adına kullanıyorsanız, kurumu bu şartlarla bağlamaya yetkili olduğunuzu kabul edersiniz.",
          ],
        },
        {
          h: "2. Hizmet ne yapar",
          p: [
            "Nöbetçi, eklediğiniz Soroban contract'ları hakkında Stellar ağındaki herkese açık verileri okur, belirlediğiniz kurallarla karşılaştırır ve seçtiğiniz kanallara (e-posta, Telegram, Slack, Discord veya webhook) uyarı gönderir.",
            "Hizmet yalnızca herkese açık ağ verisini okur. Gizli anahtarlarınızı hiçbir zaman istemez, saklamaz veya kullanmaz; işlem imzalayamaz, durduramaz ya da geri alamaz.",
          ],
        },
        {
          h: "3. Tespit garantisi yoktur",
          p: [
            "İzleme; Horizon ve Soroban RPC sağlayıcıları, mesajlaşma platformları ve e-posta sağlayıcıları gibi üçüncü taraflara bağlıdır. Uyarılar gecikebilir, hiç gelmeyebilir veya birden fazla kez gelebilir. Hizmet, olayları daha erken fark etmenize yardım eden bir araçtır; her olayın tespit edileceğini veya iletileceğini garanti etmez ve denetimlerin, anahtar yönetiminin ya da kendi güvenlik süreçlerinizin yerini tutmaz.",
            "Hizmetteki hiçbir içerik finansal, yatırım, hukuki veya güvenlik danışmanlığı değildir.",
          ],
        },
        {
          h: "4. Hesabınız",
          p: [
            "Geçerli bir e-posta adresi vermeli, şifrenizi gizli tutmalı ve hesabınıza başkasının eriştiğinden şüphelenirseniz bize gecikmeden haber vermelisiniz. Hesabınızla yapılan işlemlerden siz sorumlusunuz.",
            "Hesap oluşturmak için 18 yaşını doldurmuş olmalısınız.",
          ],
        },
        {
          h: "5. Deneme süresi, planlar ve ödeme",
          p: [
            `Yeni hesaplar ${o.trialDays} günlük ücretsiz deneme süresiyle başlar. Sonrasında hizmet yalnızca ücretli bir planla devam eder: aylık (${o.monthly} ${o.asset}) veya yıllık (${o.yearly} ${o.asset}). Fiyatlar değişebilir; değişiklik, ödemesini yaptığınız dönemi etkilemez.`,
            `Ödeme, faturanızda gösterilen adrese ve memo ile Stellar ağında ${o.asset} olarak yapılır. Plan, faturanın tutarının tamamı ulaştığında başlar. Doğru tutarı, varlığı ve memo'yu göndermek sizin sorumluluğunuzdadır; ağ ücretleri size aittir. Planlar kendiliğinden yenilenmez.`,
            "İadeler, bu şartların parçası olan iade politikasına tabidir.",
          ],
        },
        {
          h: "6. Kabul edilebilir kullanım",
          p: [
            "Hizmeti; yasalara aykırı işler için, contract'lara veya kullanıcılarına saldırmak amacıyla izleme yapmak için, bildirim kanalları üzerinden istenmeyen mesaj göndermek için, hizmeti aşırı yüklemek veya yoklamak için ya da plan sınırlarını aşmak için kullanamazsınız. Bunu yapan hesapları askıya alabiliriz.",
          ],
        },
        {
          h: "7. Erişilebilirlik ve değişiklikler",
          p: [
            "Hizmeti çalışır tutmak için çaba gösteririz ancak kesintisiz erişim sözü vermeyiz. Özellikleri değiştirebilir veya kaldırabiliriz. Hizmeti tamamen sonlandırırsak en az 30 gün önceden haber verir, ödenmiş dönemin kullanılmayan kısmını iade ederiz.",
          ],
        },
        {
          h: "8. Sorumluluk",
          p: [
            "Yasaların izin verdiği ölçüde; kaçırılan, geciken veya hatalı uyarılardan ya da Stellar ağındaki olaylardan doğan dolaylı zararlardan (fon, varlık, kâr veya veri kaybı dahil) sorumlu değiliz. Herhangi bir talep için toplam sorumluluğumuz, talepten önceki 12 ayda bize ödediğiniz tutarla sınırlıdır. Bu şartlar, tüketici haklarınız dahil, yasa gereği sınırlanamayan sorumluluğu sınırlamaz.",
          ],
        },
        {
          h: "9. Hesabın sonlandırılması",
          p: [
            "Hesabınızı istediğiniz zaman Ayarlar'dan silebilirsiniz; verileriniz gizlilik politikasında anlatıldığı gibi silinir. Bu şartlara aykırı davranan hesapları kapatabilir veya askıya alabiliriz; yasa engellemedikçe nedenini size bildiririz.",
          ],
        },
        {
          h: "10. Şartlardaki değişiklikler ve uygulanacak hukuk",
          p: [
            "Bu şartlarda önemli bir değişiklik yaparsak, değişiklik yürürlüğe girmeden önce sizi e-postayla veya uygulama içinden bilgilendiririz. Sonrasında hizmeti kullanmaya devam etmeniz yeni şartları kabul ettiğiniz anlamına gelir.",
            `Bu şartlar ${o.country} hukukuna tabidir. Yaşadığınız ülkenin zorunlu tüketici koruma kuralları sizin için geçerliliğini korur.`,
          ],
        },
      ],
    }),
    privacy: (o) => ({
      title: "Gizlilik politikası ve KVKK aydınlatma metni",
      sections: [
        {
          h: "1. Veri sorumlusu",
          p: [
            `Nöbetçi üzerinden işlenen kişisel verilerin veri sorumlusu ${o.name}${o.address ? `, ${o.address}` : ""}, ${o.country}'dir. İletişim: ${o.contact}.`,
            "Bu metin, 6698 sayılı Kişisel Verilerin Korunması Kanunu (KVKK) madde 10 kapsamındaki aydınlatma yükümlülüğünü ve Avrupa Ekonomik Alanı'ndaki kullanıcılar için GDPR'ı karşılamak üzere hazırlanmıştır.",
          ],
        },
        {
          h: "2. Hangi verileri işliyoruz",
          p: [
            "Hesap verileri: adınız, e-posta adresiniz, şifrenizin özeti (şifrenin kendisi asla saklanmaz), dil tercihiniz ve hesap tarihleri.",
            "Hizmet verileri: eklediğiniz contract adresleri, kurallar ve bildirim kanalları (girdiğiniz sohbet kimlikleri, webhook adresleri ve e-posta adresleri dahil) ile hizmetin oluşturduğu uyarı ve iletim kayıtları.",
            "Ödeme verileri: faturalar, ödemelerin Stellar adresleri ve işlem özetleri. Stellar üzerindeki ödemeler doğası gereği herkese açıktır.",
            "Destek verileri: destek talepleri, iletişim formu mesajları ve yanıtlar.",
            "Teknik veriler: kısa süreli güvenlik kayıtlarında ve istek sınırlarında IP adresiniz ve tarayıcı bilgileriniz, oturumunuzu açık tutan bir oturum çerezi. Reklam veya izleme çerezi kullanmıyoruz.",
          ],
        },
        {
          h: "3. Hangi amaçla ve hangi hukuki sebeple",
          p: [
            "Kaydolduğunuz hizmeti sunmak — izleme, uyarılar, ödeme ve destek (sözleşmenin kurulması ve ifası; KVKK md. 5/2-c).",
            "Hizmetin ve hesapların güvenliğini sağlamak, kötüye kullanımı önlemek ve tutmamız gereken kayıtları tutmak (meşru menfaat ve hukuki yükümlülük; KVKK md. 5/2-ç ve 5/2-f).",
            "Doğrulama, şifre sıfırlama, ödeme makbuzu ve önemli değişiklikler gibi hizmet e-postaları göndermek. Ayrı onayınız olmadan pazarlama e-postası göndermeyiz.",
          ],
        },
        {
          h: "4. Kimlerle paylaşıyoruz",
          p: [
            "Kişisel verilerinizi satmayız. Yalnızca hizmeti çalıştırmak için gereken sağlayıcılarla paylaşırız: barındırma sağlayıcımız, e-posta gönderim sağlayıcımız ve uyarılar için seçtiğiniz mesajlaşma platformları (ör. Telegram, Slack, Discord); bunlar göndermemizi istediğiniz uyarı metnini alır.",
            "İsteğe bağlı yapay zekâ destek asistanı açıksa, destek talebinizin metni ve hesabınızın kısa bir özeti (plan, contract ve kanal sayısı — asla gizli anahtar veya şifre değil) yanıt taslağı hazırlanması için Anthropic'e gönderilir. Yerleşik SSS asistanı hiçbir yere veri göndermez.",
            "Bu sağlayıcılardan bazıları verileri Türkiye dışında saklayabilir. KVKK md. 9'un veya GDPR'ın gerektirdiği hallerde bu aktarımlar açık rızanıza veya uygun güvencelere dayanır.",
          ],
        },
        {
          h: "5. Ne kadar süre saklıyoruz",
          p: [
            "Hesap ve hizmet verileri hesabınız var olduğu sürece saklanır. Hesabınızı sildiğinizde contract'larınız, kurallarınız, kanallarınız, uyarılarınız, destek talepleriniz ve oturumlarınız hemen silinir. Ödeme kayıtları vergi ve muhasebe mevzuatının gerektirdiği süre boyunca (Türkiye'de genellikle 10 yıl) saklanır, sonra silinir. Yedekler 30 gün içinde üzerine yazılır.",
          ],
        },
        {
          h: "6. Haklarınız",
          p: [
            "KVKK md. 11 ve GDPR kapsamında verilerinizin işlenip işlenmediğini öğrenme, bir kopyasını alma, düzeltilmesini veya silinmesini isteme, işlemeye itiraz etme ve hangi üçüncü kişilere aktarıldığını öğrenme haklarına sahipsiniz. Uyarılarınızı dışa aktarabilir ve hesabınızı uygulama içinden kendiniz silebilirsiniz.",
            `Diğer talepleriniz için bize ${o.contact} üzerinden yazın; en geç 30 gün içinde yanıtlarız. Kişisel Verileri Koruma Kurumu'na şikâyette bulunma hakkınız saklıdır.`,
          ],
        },
        {
          h: "7. Güvenlik",
          p: [
            "Şifreler yavaş ve tuzlanmış bir özet fonksiyonuyla saklanır; oturumlar güvenli, yalnızca HTTP çerezleri kullanır; üretim verilerine erişim hizmet sağlayıcıyla sınırlıdır. Hiçbir yöntem kusursuz değildir; verilerinizi etkileyen bir ihlal olursa sizi gecikmeden bilgilendiririz.",
          ],
        },
        {
          h: "8. Değişiklikler",
          p: ["Bu politikadaki değişiklikleri bu sayfada yayımlarız; önemli bir değişiklik olursa sizi e-postayla bilgilendiririz."],
        },
      ],
    }),
    refunds: (o) => ({
      title: "İade politikası",
      sections: [
        {
          h: "1. Önce ücretsiz deneme",
          p: [`Her hesap, ödeme bilgisi istenmeden ${o.trialDays} günlük ücretsiz deneme süresiyle başlar; böylece ödeme yapmadan önce hizmeti deneyebilirsiniz.`],
        },
        {
          h: "2. Ne zaman iade ederiz",
          p: [
            "Plan ödemeleri, plan başladıktan sonra kural olarak iade edilmez. Şu durumlarda, ödemenin geldiği adrese ve aynı varlıkla iade yaparız:",
            "• mükerrer ödeme veya fatura tutarının üzerinde gönderilen kısım;",
            "• bir faturayla eşleştiremediğimiz ödeme (ör. memo unutulmuş), bize yazdığınızda size ait olduğunu doğrulayabilirsek;",
            "• hizmeti sonlandırmamız veya bizden kaynaklı bir arıza nedeniyle uzun süre sunamamamız halinde ödenmiş dönemin kullanılmayan kısmı;",
            "• yasanın iade gerektirdiği diğer tüm durumlar.",
          ],
        },
        {
          h: "3. Nasıl talep edilir",
          p: [
            `Ödemeden sonraki 14 gün içinde, işlem özetiyle birlikte ${o.contact} üzerinden bize yazın veya bir destek talebi açın. 5 iş günü içinde yanıtlarız. İadeler Stellar ağı üzerinden gönderilir; ağ ücreti tutardan düşülür.`,
          ],
        },
        {
          h: "4. Tüketiciler",
          p: [
            "Tüketiciyseniz, bu politika yasal haklarınızı sınırlamaz. Hizmet ödeme ulaşır ulaşmaz ve sizin talebinizle başladığından, Mesafeli Sözleşmeler Yönetmeliği uyarınca anında ifa edilen dijital hizmetlerde cayma hakkı, yasanın izin verdiği ölçüde bu noktada sona erebilir.",
          ],
        },
      ],
    }),
  };

  window.NOBETCI_LEGAL = { updated: UPDATED, en, tr };
})();
