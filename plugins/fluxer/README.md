# Fluxer için Orca eklentisi

Bu eklenti bir [Fluxer](https://fluxer.com) botunu bir Orca botuna bağlar. Ajan Fluxer mesajlarını okur, yazar ve tepki ekler. Bottan bahsedildiğinde, botun mesajına yanıt verildiğinde ya da bota DM geldiğinde Orca botu uyanır ve yanıtını aynı konuya yazar. Bot, her Fluxer sunucusunda Orca botunun adını ve avatarını alır. Sahibi DM'den kanal açma, rol verme gibi yönetim işlerini de yaptırabilir.

- Resmî Orca ≥ 1.4.299 ile çalışır. Eklenti kimliği `fluxer`, çalışma profili `trusted-worker`'dır.
- Kişiye ya da sunucuya özel sabit içermez. Sunucu adresi ayarlanabilir; varsayılanı `https://fluxer.com`'dur.
- Kurulum tek komutla yapılır: `fluxer-setup`. Panel gerekmez, bu yüzden penceresiz bir Orca sunucusunda (`orca serve`) da çalışır.

## Kurulum (5 adım)

Gerekenler: `orca` CLI'ı ve Node 18 ya da üstü. Uzak bir Orca sunucusu için o sunucuya `ssh` erişimi.

**1. Fluxer'da bir uygulama açın.** Fluxer → User Settings → Applications → **New application**. Uygulamanın **Bot** bölümünden bot token'ını kopyalayın. Token'ı kimseyle paylaşmayın.

**2. Orca'da bir bot açın** (örneğin `Hoshi`). Adı ve avatarı Fluxer'daki bota da geçer.

**3. Eklentiyi kurun.**

```sh
orca plugin catalog add barisdemirhan/orca-plugins
orca plugin install barisdemirhan.fluxer      # Orca izin özetini ve parmak izini gösterir;
                                              # onaylamak için aynı komutu --approve <parmak izi> ile yeniden çalıştırın
```

Uzak sunucu için komutlara `--environment <ad>` ekleyin.

**4. Kurulum komutunu çalıştırın.**

```sh
curl -fsSLo fluxer-setup.mjs https://raw.githubusercontent.com/barisdemirhan/orca-plugins/main/plugins/fluxer/bin/fluxer-setup.mjs
node fluxer-setup.mjs --bot Hoshi --server https://chat.example.com
```

Eklenti uzak bir Orca sunucusundaysa komutu kendi bilgisayarınızda şöyle çalıştırın: `node fluxer-setup.mjs --bot Hoshi --environment <ad> --ssh <sunucu>`. Komut eklentinin kurulum ucuna bir SSH tüneliyle ulaşır.

Komut sırayla şunları yapar. Biten adımları atlar, yarım kalanı tamamlar; bu yüzden kesilirse aynı komutu yeniden çalıştırmak yeter.

1. Bot token'ını **gizli girişle** ister, kaydeder ve Fluxer bağlantısını doğrular.
2. Orca botuna `Fluxer · Hoshi` adlı `webhook.call` otomasyonunu ekler. Otomasyonun webhook adresini ve imza sırrını gizli girişle ister, eklentiye bağlar.
3. Bota `fluxer` MCP aracını ekler ve oturumunu **yapıştırma gerektirmeden** açar.
4. Botun adını ve avatarını Fluxer'daki her sunucuya uygular.
5. Tek tıklık **davet bağlantısını** ve **sahip eşleştirme kodunu** yazar, sonra DM'i bekler. Botun zaten bir sahibi varsa bu adımı atlar ve ikinci bir sahibin panelden nasıl eklendiğini söyler.

Sırlar ortam değişkenlerinden de okunabilir: `FLUXER_BOT_TOKEN`, `FLUXER_WEBHOOK_URL`, `FLUXER_WEBHOOK_SECRET`. Komut bunları hiçbir çıktıya, günlüğe ya da komut satırı argümanına yazmaz; yalnız eklentiye gönderir. Eklenti onları işletim sisteminin anahtar deposunda tutar.

**5. Botu davet edin ve sahibi eşleştirin.** Davet bağlantısını açıp botu sunucunuza ekleyin. Ardından komutun yazdığı kodu (`ABCD-EFGH`) bota **DM** olarak gönderin. Komut DM'i görünce son özeti yazar: bağlantı, webhook, MCP oturumu, sahip, sunucu başına ad ve avatar, eksik izinler. `--no-wait` ile beklemeden çıkabilir, DM'den sonra komutu yeniden çalıştırıp özeti görebilirsiniz.

Son olarak komut, botun genel profili için elle yapılacak tek adımı yazar ve avatar dosyasını `~/Downloads` klasörüne kaydeder: Fluxer → User Settings → Developer → Applications → botunuzun uygulaması → Bot profile.

### Diğer komutlar

| Komut | Ne yapar |
| --- | --- |
| `fluxer-setup status --bot Hoshi` | Neyin kurulu, neyin eksik olduğunu gösterir. |
| `fluxer-setup owner --bot Hoshi` | İlk sahip için eşleştirme kodu üretir; sahip varsa panel yolunu söyler. `owner status` sahipleri listeler. |
| `fluxer-setup access --bot Hoshi` | Kanalda kimin botu uyandırabileceğini gösterir; `--in-threads on`, `--users <id,…>`, `--roles <id,…>`, `--block <id,…>` (engel listesine ekler) ile daraltır. Genişletme panelden ya da Fluxer'dan sahip onayıyla (bkz. "Erişimi Fluxer'dan yönetmek"). |
| `fluxer-setup identity --bot Hoshi` | Orca botunun adını ve avatarını yeniden uygular. |
| `fluxer-setup reset --bot Hoshi` | Kurulumun eklediği her şeyi kaldırır (aşağıda). |

Hepsi `--environment <ad> --ssh <sunucu>` alır. `--setup-url` eklentinin kurulum adresini, `--plugin` birden fazla Fluxer eklentisi varsa eklenti anahtarını seçer.

### Sıfırlama

`fluxer-setup reset --bot Hoshi` şunları kaldırır ve kaldırdıklarını listeler: `Fluxer · Hoshi` otomasyonu, botun `fluxer` aracı ve oturumu, eklentinin ayarları, bot token'ı, imza sırrı, MCP oturumları, sahipler, bekleyen eşleştirme kodu ve indirilen ekler.

Baştan kurmak için önce `fluxer-setup reset`, sonra `fluxer-setup` çalıştırın; sahipler de silindiği için yeni kurulum yeniden ilk sahibi eşleştirir.

**Sıra önemlidir: önce `reset`, sonra botu silin ya da yeniden açın.** Otomasyon ve `fluxer` aracı Orca botuna bağlıdır; reset bunları botun kimliğiyle bulur. Bot önce silinirse `fluxer-setup reset --bot Hoshi` yine çalışır, ama yalnız eklentinin kendi durumunu temizler: bot token'ı, imza sırrı, MCP oturumları, sahipler, DM ve kanal listeleri, bekleyen kodlar, kimlik ve konu durumu. Botun aracı ve oturumu botla birlikte gittiği için bulunamaz, silinmez; `Fluxer · Hoshi` adlı bir otomasyon Orca'da kalmışsa komut bunu uyarıyla söyler ve silmez, Automations'tan elle kaldırın.

Orca botuna, Fluxer uygulamasına ve eklentinin kendisine dokunmaz. Onları silmek isterseniz:

- Orca botu: Orca'da bot → Bot settings → Delete bot.
- Fluxer uygulaması (ve token'ı): Fluxer → User Settings → Applications → uygulama → Delete.
- Eklenti: `orca plugin uninstall barisdemirhan.fluxer`.

## Botun izinleri

Davet bağlantısı şu izinleri ister. `permissions` değeri: **`2251800149355601`**

| İzin | Bit | Neden |
| --- | --- | --- |
| `VIEW_CHANNEL` | 10 | Uyandığı kanalları görmek |
| `SEND_MESSAGES` | 11 | Yanıt yazmak |
| `READ_MESSAGE_HISTORY` | 16 | Bağlamı ve yanıtları okumak (`fluxer_read`, `fluxer_find`) |
| `ADD_REACTIONS` | 6 | 👀 ve ✅ tepkileri |
| `ATTACH_FILES` | 15 | `fluxer_post` ile dosya göndermek |
| `EMBED_LINKS` | 14 | Yanıtlardaki bağlantı önizlemeleri |
| `CHANGE_NICKNAME` | 26 | Her sunucuda Orca botunun adını almak |
| `MANAGE_CHANNELS` | 4 | Yönetim: kanal açmak ve düzenlemek |
| `MANAGE_ROLES` | 28 | Yönetim: rol vermek ve almak |
| `MANAGE_MESSAGES` | 13 | Yönetim: başkalarının mesajlarını silmek |
| `PIN_MESSAGES` | 51 | Yönetim: mesaj sabitlemek ve kaldırmak |
| `CREATE_INSTANT_INVITE` | 0 | Yönetim: davet oluşturmak |

Yönetim izinlerini vermek istemiyorsanız davet ekranında işaretlerini kaldırabilirsiniz; o zaman yalnız ilgili yönetim aracı çalışmaz ve hata hangi iznin eksik olduğunu söyler. Bit değerleri Fluxer'ın `packages/constants/src/ChannelConstants.ts` dosyasındaki `Permissions` tanımından alınmıştır.

## Sahip ve yönetim araçları

Sahip, botun yönetim araçlarını kullanabilen Fluxer kullanıcısıdır. Sahip yoksa yönetim araçları kapalıdır.

- **İlk sahip:** Bot sahipsizken `fluxer-setup` (ya da `fluxer-setup owner`) tek kullanımlık bir kod üretir. Kod 10 dakika geçerlidir; 5 hatalı denemede geçersiz olur. Kodu doğru gönderen ilk kişi sahip olur ve DM izin listesine (`dmAllowedUsers`) eklenir.
- **Sonraki sahipler:** Bir sahip varken kurulum ucu yeni eşleştirme kodu üretmez. İkinci sahip Orca'daki Fluxer panelinden eklenir: Owner → "Pair another owner". Sahip silmek yalnız panelden ya da `fluxer-setup reset` ile olur (DM listesi Fluxer'dan da yönetilir, aşağıda); kurulum ucu bu listeleri ne ekleyebilir ne silebilir: `ownerUsers` ya da `dmAllowedUsers` anahtarı taşıyan her `config.save` isteği, değeri ne olursa olsun (mevcut listenin aynısı da), açık bir hatayla reddedilir.
- **Haber:** Yeni bir sahip eşleşince var olan sahiplere bot DM ile kısa bir haber yollar: yeni sahibin adı ve kimliği. Haber kodu içermez. Beklemediğiniz bir sahip görürseniz panelden silin.
- **Kod beklenirken:** DM'ler ajana gitmez. Arama, harf ve rakam dışındaki her şey (boşluk, tire, alt çizgi, nokta, ters tırnak, sıfır genişlikli boşluk) atılmış metinde yapılır. DM yalnız koddan oluşuyorsa (ters tırnak içinde de olabilir) kod olarak denenir: doğruysa eşleşir, yanlışsa yanlış deneme sayılır ve bot ⚠️ tepkisi verir. Gerçek kodu ek metinle içeren DM'ler ⚠️ alır, yanlış deneme sayılmaz ve kod geçerli kalır. Kodu içermeyen mesajlar (`TASK-2345`, `DATABASE` gibi koda benzeyenler de) ajana her zamanki gibi gider. Kod hiçbir zaman ajana giden metne girmez.
- **Kanalda görünen kod iptal edilir.** Botun gördüğü bir sunucu kanalı mesajı gerçek kodu herhangi bir biçimde içerir ve başarılı bir eşleştirme değilse kod hemen geçersiz olur. Bu, bota seslenmeyen sıradan mesajları ve `allowedChannels` dışındaki kanalları da kapsar. Mesaj ajana gitmez ve ⚠️ alır. Kod beklemekte olan `fluxer-setup` bunu tek satırla söyler ve yeni bir kod üretir; beklemiyorsa bir sonraki çalıştırmada aynı uyarıyla yeni kodla devam eder. Panelin Sahip kartı da kodun iptal edildiğini gösterir. Kodu tek başına içeren ve bota seslenen bir kanal mesajı (izinli kanalda) göndereni yine eşleştirir; kod ilk kullanımda tükendiği için bunu başkası tekrar kullanamaz.
- **Kodu DM ile gönderin.** Kanalda yazılan kod, o kanaldaki herkesin gözü önünde kullanılır ya da iptal olur. Bot bir kanalda mesaj içeriğini göremiyorsa (kanal izni ya da Message Content intent'i yoksa) oradaki kodu fark edemez ve iptal edemez; bu yüzden kodu her zaman DM ile gönderin.
- **Araçlar:** `fluxer_admin_list` (kanalları ve üyeleri listeler), `fluxer_channel_create`, `fluxer_channel_edit`, `fluxer_role_set`, `fluxer_pin`, `fluxer_message_remove`, `fluxer_invite_create`, `fluxer_access_set`.
- **Yetki:** Ajan bu araçları yalnız sahibin gönderdiği bir mesajla uyandığında kullanabilir. O uyandırmayla bir `admin_grant` gelir; izin o mesaja, o yazara ve onu ilk kullanan MCP oturumuna bağlıdır ve 10 dakika geçerlidir. Aynı oturum o süre içinde birden çok işlem yapabilir ("üç kanal aç" gibi), başka bir oturum, başka birinin mesajı, başka bir mesajın izni ya da süresi geçmiş bir izin reddedilir. `fluxer-setup` otomasyonu her uyandırmayı yeni bir sohbette (`--runs-in new`) başlatır, böylece izin sonraki uyandırmalara taşınmaz.
- **Seçenek tıklaması yetki vermez:** `kind: "choice"` uyandırması, tıklayan sahip olsa da `admin_grant` taşımaz; seçeneğin metnini ajan yazmıştır. Yönetim işlemi için sahip isteğini mesaj olarak yazar.
- **Sınır:** Yetki, sahibin mesajından sonra ajanın okuduğu içerikteki talimatlara karşı koruma sağlamaz. Sahip "şu kanalı oku ve özetle" dediğinde o kanalda yazan biri ajana yönetim işlemi yaptırmaya çalışabilir; izin süresince ajan bunu sahibin isteği sanabilir. Yönetim isteklerini dar tutun.
- Fluxer bir işlemi 403 ile reddederse araç hangi iznin eksik olduğunu söyler.

## Erişimi Fluxer'dan yönetmek

Orca, uzak bir Orca sunucusundaki eklentinin panelini göstermez. Erişim ayarları bu yüzden Fluxer'da bota yazarak yönetilir: "şu kişiye DM izni ver", "botu yalnız konularda uyandır" gibi.

- **Okuma:** `fluxer_access_get` kanalda kimin (`allowedUsers`), hangi rolün (`allowedRoles`), hangi kanalların (`allowedChannels`), yalnız konu içinin (`onlyInThreads`), engellilerin (`blockedUsers`), DM izin listesinin (`dmAllowedUsers`), DM anahtarının (`respondToDMs`) ve sahiplerin güncel hâlini verir. `admin_grant` istemez.
- **Değiştirme:** `fluxer_access_set` yönetim aracıdır; yalnız sahibin mesajıyla uyanan oturum kullanabilir. `add` / `remove` listeleri ve `onlyInThreads` / `respondToDMs` alır.
- **Daraltma hemen uygulanır.** Kimseyi fazladan içeri almayan değişiklik (engel eklemek, DM listesinden çıkarmak, konu şartını açmak…) beklemez. Tek istisna: değişiklikten sonra isteyen sahibin botu uyandırabileceği hiçbir yol kalmıyorsa (DM kapalı ve dinlenen kanalların hiçbirinde yazamıyor) istek genişletme gibi ✅ bekler ve onay mesajı bunu açıkça söyler.
- **Genişletme sahibin onayını bekler.** Bot, isteği gönderen sahibe DM'le neyin değişeceğini ad, kullanıcı adı ve kimlikle yazar ve altına ✅ / ❌ koyar. Yalnız o sahibin o mesaja verdiği ✅ uygular. Onay tek kullanımlıktır, 10 dakika geçerlidir, eklenti yeniden başlarsa ya da ayarlar bu arada değişirse düşer. Sahip başına bir istek bekler; yenisi eskisini iptal eder. Bot sonucu DM ile bildirir; bu tepki ajanı uyandırmaz.
- **Boşalan liste genişletmedir:** `allowedUsers`, `allowedRoles` ya da `allowedChannels` listesinden son kaydı silmek herkese ya da her kanala açar. `dmAllowedUsers` boşalınca yalnız sahipler kalır; bu daraltmadır.
- Bir istekte genişleten bir parça varsa isteğin **tamamı** onay bekler.
- Ajan onayı taklit edemez: botun kendi tepkisi sayılmaz; `fluxer_edit`, `fluxer_delete`, `fluxer_react` ve `fluxer_message_remove` onay mesajını reddeder.
- `ownerUsers` bu yoldan değişmez; sahip bu yoldan engellenemez de.

### DM başlatmak ve adla bulmak

- `fluxer_post`, `channel_id` yerine `user_id` alır (ikisinden tam biri) ve DM'i kendisi açar. Yalnız sahiplere ve DM izin listesindekilere gönderir; engelli kişi her zaman reddedilir. `channel_id` bir DM kanalıysa aynı kural geçerlidir (grup DM'inde herkes listede olmalı). `admin_grant` istemez, çünkü istek başka bir bottan da gelebilir. `respondToDMs` kapalıysa mesaj gider, ama sonuç karşı tarafın yanıtının ajanı uyandırmayacağını söyler.
- Aynı kural DM'deki eski mesajı `fluxer_edit` ile değiştirmekte ve `fluxer_react` ile tepki eklemekte de geçerlidir; grup DM'inde bu ikisi her zaman reddedilir.
- `fluxer_lookup` kanalı ya da kişiyi adıyla bulur (en az 2 harf, en çok 10 sonuç). Türkçe harflerde büyük/küçük ve aksan farkı önemsizdir. Yalnız botun görebildiği kanallar döner; kişi sonucunda `can_dm` botun ona DM başlatıp başlatamayacağını söyler. Sunucu başına en çok 10.000 üye taranır.

## Ad ve avatar

Bot, `--bot` ile seçilen Orca botunun adını (`bot.json` içindeki `name`) ve avatarını (`avatar.png`) her Fluxer sunucusunda kendi sunucu profiline uygular.

- Kurulumda, Orca botunun adı ya da avatarı değiştiğinde kendiliğinden ve `fluxer-setup identity` ile çalışır. Hiçbir şey değişmediyse Fluxer'a istek gitmez. Fluxer'ın 30 dakikada 25 avatar değişikliği sınırına uyulur: doğrulanamayan ("could not verify") bir avatar kendiliğinden en çok 30 dakikada 3 kez yeniden gönderilir; `fluxer-setup identity` her zaman dener.
- Bir sunucuda `CHANGE_NICKNAME` izni yoksa ya da Fluxer örneğinde sunucu başına profil kapalıysa özet bunu söyler.
- Botun genel profili API'yle değiştirilemez; elle: Fluxer → User Settings → Developer → Applications → botunuzun uygulaması → Bot profile.

## Uyandırma ve DM'ler

Bot şu durumlarda Orca botunu uyandırır: bottan bahsedildiğinde, botun mesajına yanıt verildiğinde, botun takip ettiği bir konuya yazıldığında ve DM geldiğinde. Dakikada en çok 30 uyandırma yapılır; aynı mesaj iki kez işlenmez.

- **DM'ler:** Yalnız `dmAllowedUsers` listesindeki kullanıcıların ve sahiplerin DM'leri botu uyandırır. Liste boşsa yalnız sahipler yazabilir; sahip de yoksa hiçbir DM ajanı uyandırmaz ve DM'ler yalnız eşleştirme kodu için kullanılır. Sahip eşleşince listeye eklenir. Liste panelden ya da Fluxer'dan (aşağıda) düzenlenir.
- **Kim sorabilir, yalnız konular, engelleme (Discord otomasyonunun `inThread` / `from` / `exceptFrom` karşılığı):** Üç ayar da varsayılan olarak kapalı/boştur; eski ayar dosyalarında bu alanlar yoksa davranış değişmez. Paneldeki "Wake an agent" kartından (ya da `fluxer-setup access` ile) ayarlanır:
  - `onlyInThreads`: kanallarda bot yalnız konu içinde uyanır (DM'ler etkilenmez).
  - `allowedUsers` / `allowedRoles`: biri doluysa kanalda yalnız listedeki kullanıcılar, sahipler ve listedeki bir role sahip üyeler botu uyandırır. Rol, Fluxer'ın `MESSAGE_CREATE` olayındaki `member.roles` alanından okunur; rol bilgisi gelmeyen olay (ör. bazı tepki olayları) rol listesi doluyken geçmez. DM izin listesi (`dmAllowedUsers`) ve sahip kodu eskisi gibi çalışır.
  - `blockedUsers`: bu kullanıcılar kanalda da DM'de de botu uyandıramaz; her izin listesinden önce gelir.
  - `fluxer-setup access` yalnız daraltabilir (gevşetme panelden ya da Fluxer'dan sahip onayıyla): `onlyInThreads` kapatılamaz, engel listesinden kimse çıkarılamaz. İki izin listesi birlikte çalışır (kullanıcı listesinde **ya da** bir rolde olmak yeter), bu yüzden biri doluyken hiçbirine yeni kimlik eklenemez; dolu listeden kimlik çıkarılabilir ama liste boşaltılamaz. `--users` ve `--roles` listenin yeni hâlidir, `--block` mevcut engel listesine ekler. Komut, bu alanları tanımayan eski bir eklentide hiçbir şey değiştirmeden "eklentiyi güncelleyin" der.
  - Kimlikler metin olarak gönderilir ve her liste en çok 100 kimlik tutar; geçersiz ya da fazla kimlik atılmaz, kayıt reddedilir.
  - Daraltma kuralı yalnız bu dört ayarı kapsar. Kurulum ucu (`/setup`), 0.3.1'deki gibi `allowedChannels` listesini boşaltabilir ve `ignoreBots`'u kapatabilir: panelsiz sunucuda bu ayarları değiştirmenin tek yolu budur. Yani o sunucuda kabuk erişimi olan biri (kandırılmış bir ajan dahil), geçerli bir kurulum koduyla bu iki ayarı gevşetebilir.
  Örnek: `fluxer-setup access --bot Hoshi --in-threads on --roles 323456789012345678 --block 999888777666555444`.
- **0.2.x'ten yükseltirken:** 0.2.x'te boş `dmAllowedUsers` "herkes" demekti; 0.3.0'da "yalnız sahipler" demek. Herkesten DM almak isteyen kurulumlar kişileri panelden listeye eklemeli.
- **`webhook.call` ve Orca Cloud:** Uyandırma Orca Cloud üzerinden gider. Her isteğin gövdesi (Fluxer mesajı ve yazarı) bulutta 7 gün tutulur. Bunu istemiyorsanız panelden `agent.launch` yolunu seçin; o yol bu bilgisayarda sade bir ajan başlatır, bir Orca botu değil.
- Ajana yanıtını `fluxer_post` ile `reply_to` vererek aynı konuya yazması söylenir. 👀 iletildiğini, ✅ yanıtlandığını gösterir.

- **Yazıyor göstergesi (0.4.0):** Bot uyandıktan sonra ajan yanıtlayana kadar (en çok 10 dakika) kanalda "yazıyor…" gösterir; `agent.launch` yolunda ajan bitince, `webhook.call` yolunda botun `fluxer_post` yanıtıyla kesilir. Ajan konudan ayrılırsa o konunun bekleyen yanıtları da kapanır.
- **Seçenekler (0.4.0):** Fluxer mesajlarında düğme yoktur. `fluxer_post`'a `choices` verilirse bot seçenekleri mesajın sonuna numaralı satırlar (`1️⃣ …`) olarak yazar ve altına aynı tepkileri koyar; izinli biri birine tıklayınca ajan, seçeneğin metniyle (`kind: "choice"`) uyandırılır. Mesaj başına ilk tıklama sayılır; teklif 1 saat geçerlidir. `ignoreBots` açıkken bot tıklamaları sayılmaz. Tepki eklenemezse (ör. izin yok) araç hata vermez: mesaj kimliklerini bir `warning` ile döndürür.

Ajan araçları: `fluxer_find`, `fluxer_read`, `fluxer_post` (konu açma, 4000 karakterde bölme, en çok 10 MB dosya, `embeds` ile kart, `choices` ile tepki seçenekleri), `fluxer_download` (mesajın eklerini bu bilgisayara kaydeder, dosya başına 25 MB; yalnız mesajın kendi ekleri; dosyalar `~/.orca/fluxer/downloads/<mesaj>/<ek kimliği>-<ad>` altına yazılır, `fluxer_post` ile geri gönderilebilir ve `plugin.reset` ile silinir), `fluxer_react`, `fluxer_edit` ve `fluxer_delete` (yalnız botun kendi mesajları), `fluxer_leave_thread`, `fluxer_lookup`, `fluxer_access_get`.

### Slack / Discord ile karşılaştırma

| Orca'da Slack/Discord | Fluxer eklentisinde |
| --- | --- |
| Bahsetme, DM, yanıt, takip edilen konu uyandırır | Aynı (`kind`: mention, dm, reply, thread) |
| "Yazıyor…" göstergesi | Var (0.4.0) |
| Kart (`--card-file`) | `fluxer_post` `embeds` |
| Düğmeli seçenek (`--choice`) | Düğme yok; `choices` ile sayı tepkileri |
| Dosya gönderme / indirme | `fluxer_post` `files`, `fluxer_download` |
| 👀 / ✅ tepkileri | Aynı |
| Konudan ayrılma | `fluxer_leave_thread`: takip ettiği konuya kısa bir onay satırı yazar, sonra ayrılır; biri botu anınca yeniden takip eder |
| Mesaj düzenleme | Yok sayılır (Orca'nın yerel bağlayıcıları da düzenleme olayını işlemez) |
| Mesaj silme | Bekleyen yanıt, yazıyor göstergesi, sunulan seçenekler ve gelen kutusu kaydı silinir |
| Tam HTML sayfa | `fluxer_post`, `html` çitindeki tam belgeyi `.html` ek olarak yollar; parçacıklar satır içinde kalır |
| "Who can ask", `inThread` / `from` / `exceptFrom` | `allowedUsers`, `allowedRoles`, `onlyInThreads`, `blockedUsers` (panel ve `fluxer-setup access`) |
| Ajan hata verirse | ⚠️ tepkisi ve mesaja kısa bir yanıt bildirimi |

### Resmî Orca'da eklentinin sınırı

Eklenti stok Orca'da çalışır; aşağıdakiler eklenti API'sinin dışındadır:

- `orca bot reply` ve konuşmaya bağlı yanıt, bot sohbeti rozeti/kaynağı, bot bağlantıları ekranı, Orca'nın "Who can ask" arayüzü (eklentinin kendi kim-sorabilir listeleri vardır): Fluxer konuşması Orca'nın bot sohbetine bağlanamaz. Ajan `fluxer_post` ile yanıtlar; izinler eklentinin kendi listeleridir.
- Otomasyon tetikleyicisi `on: fluxer …`: eklenti otomasyon kaynağı kaydedemez. `inThread` / `from` / `exceptFrom` karşılıkları eklentinin kendi ayarlarıdır (yukarıda).
- Ajanın son mesajını Fluxer'a göndermek: Orca eklentiye yalnız durum olayı verir, içerik vermez; ajan kendi yanıtını `fluxer_post` ile yazmalıdır.

## Güvenlik

- Bot token'ı ve imza sırrı yalnız işletim sisteminin anahtar deposunda tutulur (macOS Anahtar Zinciri, Windows DPAPI, Linux Secret Service). Anahtar deposu yoksa eklenti kaydetmeyi reddeder. Ajanlar token'ı hiç görmez.
- MCP sunucusu ve kurulum ucu yalnız `127.0.0.1:39271` üzerinde dinler; loopback olmayan `Host` ya da `Origin` başlıklı istekleri reddeder. MCP çağrıları OAuth (PKCE) ister; diskte yalnız token karmaları tutulur.
- Kurulum ucu bir kurulum kodu ister. `POST /setup/code` kodu HTTP yanıtında döndürmez; eklentinin veri dizinine, yalnız Orca kullanıcısının okuyabildiği bir dosyaya yazar: `~/.orca/fluxer/setup-code` (dizin 0700, dosya 0600). `fluxer-setup` kodu bu dosyadan, uzak kurulumda `ssh <sunucu> cat …` ile okur; kod komut satırı argümanına, çıktıya ve günlüğe girmez. Kod tek kullanımlıktır: ilk doğru kullanımda dosya silinir ve komut 10 dakikalık (her istekte uzayan) bir kurulum oturumuyla devam eder. Kullanılmayan kod 10 dakikada, 5 hatalı denemede, eklenti durunca ya da sıfırlanınca silinir.
- Kurulum ucu sahip ve DM kullanıcısı listelerini değiştiremez (bu anahtarlardan birini taşıyan her `config.save` açık bir hatayla reddedilir) ve bir sahip varken sahip eşleştirme kodu üretmez. Bu uçtan bu listeler değişmez: sahipler panelden ya da `fluxer-setup reset` ile, DM listesi panelden ya da Fluxer'dan sahip onayıyla değişir; reset token'ı da sildiği için kurulum ucu üzerinden sahip zinciri kurulamaz.
- Erişimi genişleten her `fluxer_access_set` isteği sahibin Fluxer'daki ✅'sine bağlıdır; ajan bu onayı veremez.
- MCP sunucusu yalnız kendi verdiği `Mcp-Session-Id` değerlerini kabul eder; bilinmeyen bir kimlik 404 alır.
- Gizli değerleri soran sorular ham modda okunur: yazılan, silinen ya da yeniden çizilen hiçbir karakter ekrana gitmez, yalnız soru etiketi yazılır.

## Sorun giderme

| Belirti | Çözüm |
| --- | --- |
| `The Fluxer plugin does not answer at …` | Eklenti kurulu ve açık mı: `orca plugin list`. Kapalıysa `orca plugin enable barisdemirhan.fluxer`. Eklenti uzak sunucudaysa `--environment` ile `--ssh` verin. |
| `The SSH tunnel to <sunucu> ended early (exit N): …` | Tünelin `ssh` süreci erken kapandı; `ssh <sunucu>` elle açılıyor mu bakın. Mesajın sonundaki metin ssh'ın kendi hata satırıdır. Tünel, `ControlMaster` açık olsa bile kendi bağlantısını kurar (`ControlMaster=no`, `ControlPath=none`). |
| `The plugin runs on <ad>; … Pass --ssh <host>` | Uzak sunucu için tünel gerekir: `--ssh <sunucu>` ekleyin ya da komutu o sunucuda çalıştırın. |
| `no OS keyring` | Sunucuda anahtar deposu yok. Linux'ta Secret Service (örneğin `gnome-keyring`) kurun. |
| `Fluxer did not connect: …` | Token yanlış ya da sunucu adresi hatalı. Komutu yeniden çalıştırın; yeni token'ı ister. `--server` adresini kontrol edin. |
| `The plugin keeps refusing a new setup code` | Başka bir `fluxer-setup` aynı anda çalışıyor olabilir; onu bitirip yeniden deneyin. Sürerse eklentiyi `orca plugin restart barisdemirhan.fluxer` ile yeniden başlatın. |
| `/setup cannot add to ownerUsers` | Sahip kurulum ucundan eklenemez; `fluxer-setup owner --bot Hoshi` ile kod alıp bota DM'leyin. |
| `reset` sonrası `kept Hoshi's "fluxer" tool` | O araç bu eklentinin MCP adresini (`http://127.0.0.1:39271/mcp`) göstermiyor; bilerek bırakıldı. Gerekirse `orca bot tools rm fluxer --bot Hoshi` ile elle silin. |
| `orca bot tools connect …` hata verdi | Komutu yeniden çalıştırın; yalnız oturum adımı tekrarlanır. |
| Davet bağlantısı yok | Komut uygulama kimliğini (Application ID) sorar: Fluxer → User Settings → Applications → uygulama. `FLUXER_APPLICATION_ID` ile de verilebilir. |
| Kodun süresi doldu ya da yanlış denemelerle düştü | `fluxer-setup owner --bot Hoshi` ile yeni kod alın. |
| Özette `missing CHANGE_NICKNAME` | Botun rolüne izni verin ya da davet bağlantısıyla botu yeniden ekleyin; sonra `fluxer-setup identity`. |
| Avatar yalnız genel profilde | Fluxer örneğinde sunucu başına profil kapalı; avatarı genel profile elle yükleyin. |
| 39271 portu dolu | Başka bir uygulama portu kullanıyor; MCP adresi manifestte sabit olduğundan port değiştirilemez. |

## Geliştirme

```sh
npm install
npx tsc -p .          # typecheck
npx oxlint src        # lint
orca plugin test .    # testler: sahte Fluxer, sahte gateway ve PATH'te sahte orca; ağa çıkmaz
orca plugin check .   # manifest denetimi ve panel senaryoları
```

`src/setup-cli.test.ts`, `fluxer-setup` komutunu uçtan uca dener: ilk kurulum, yarıda kesilip yeniden çalıştırma, sıfırlama ve sıfırlamadan sonra yeniden kurulum. Token, imza sırrı, webhook adresi ve kurulum kodunun hiçbir çıktıya, günlüğe ya da ajana giden metne sızmadığını da doğrular. `src/hidden-input.test.ts`, gizli soruyu sahte bir terminalde geri silme, Ctrl-U, Ctrl-W, Ctrl-L ve yeniden boyutlandırmayla dener.

Eklenti `@fluxerjs/core` yerine kendi küçük istemcisini kullanır: Node 22'nin yerleşik `WebSocket` ve `fetch` API'leri gateway ve REST için yetiyor, hız sınırları ve yeniden deneme eklentinin kurallarına göre uygulanıyor. Başka bir projeden kod kopyalanmadı.

## Bilinen sınırlar

- Fluxer'ın mesaj API'sinde düğme (components) yoktur; seçenekler tepkilerle sunulur. Mesaj düzenleme ve silme olayları ajanı uyandırmaz (silme yalnız bekleyen yanıtı iptal eder).
- MCP portu 39271 sabittir; çakışırsa sunucu başlamaz.
- Orca masaüstü uygulaması uzak sunucudaki eklentinin panelini göstermez ([docs/upstream-issue-draft.md](docs/upstream-issue-draft.md)); kurulum bu yüzden `fluxer-setup` ile, erişim ayarları Fluxer'dan yapılır. `ownerUsers` ve `ignoreBots` Fluxer'dan değişmez.
- Kurulum kodu dosyası Orca kullanıcısıyla aynı işletim sistemi kullanıcısı olarak çalışan her süreç tarafından okunabilir; kabuk erişimi olan bir ajan da buna dahildir. Böyle bir ajan ayarları değiştirebilir ya da sahipsiz bir botta ilk sahip kodunu üretebilir; sahip olmak için yine de kodun Fluxer'dan gönderilmesi gerekir. Sahip varken sahip listesine dokunamaz.
- Yönetim izni, sahibin mesajından sonra ajanın okuduğu içerikteki talimatlara karşı koruma sağlamaz (bkz. "Sahip ve yönetim araçları").
- `webhook.call` yolunda mesaj gövdeleri 7 gün Orca Cloud'da kalır.
- Eklenti tek bir bot token'ı tutar.

## Lisans

MIT
