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

Katalog eklemeden doğrudan depodan da kurulabilir: `orca plugin install barisdemirhan/orca-plugins` (belirli bir dal ya da etiket için `…/orca-plugins@<ref>`). Uzak sunucu için komutlara `--environment <ad>` ekleyin.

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
5. Tek tıklık **davet bağlantısını** ve **sahip eşleştirme kodunu** yazar, sonra DM'i bekler.

Sırlar ortam değişkenlerinden de okunabilir: `FLUXER_BOT_TOKEN`, `FLUXER_WEBHOOK_URL`, `FLUXER_WEBHOOK_SECRET`. Komut bunları hiçbir çıktıya, günlüğe ya da komut satırı argümanına yazmaz; yalnız eklentiye gönderir. Eklenti onları işletim sisteminin anahtar deposunda tutar.

**5. Botu davet edin ve sahibi eşleştirin.** Davet bağlantısını açıp botu sunucunuza ekleyin. Ardından komutun yazdığı kodu (`ABCD-EFGH`) bota **DM** olarak gönderin. Komut DM'i görünce son özeti yazar: bağlantı, webhook, MCP oturumu, sahip, sunucu başına ad ve avatar, eksik izinler. `--no-wait` ile beklemeden çıkabilir, DM'den sonra komutu yeniden çalıştırıp özeti görebilirsiniz.

Son olarak komut, botun genel profili için elle yapılacak tek adımı yazar ve avatar dosyasını `~/Downloads` klasörüne kaydeder: Fluxer → User Settings → Developer → Applications → botunuzun uygulaması → Bot profile.

### Diğer komutlar

| Komut | Ne yapar |
| --- | --- |
| `fluxer-setup status --bot Hoshi` | Neyin kurulu, neyin eksik olduğunu gösterir. |
| `fluxer-setup owner --bot Hoshi` | Yeni bir sahip eşleştirme kodu üretir. `owner status` sahipleri listeler. |
| `fluxer-setup identity --bot Hoshi` | Orca botunun adını ve avatarını yeniden uygular. |
| `fluxer-setup reset --bot Hoshi` | Kurulumun eklediği her şeyi kaldırır (aşağıda). |

Hepsi `--environment <ad> --ssh <sunucu>` alır. `--setup-url` eklentinin kurulum adresini, `--plugin` birden fazla Fluxer eklentisi varsa eklenti anahtarını seçer.

### Sıfırlama

`fluxer-setup reset --bot Hoshi` şunları kaldırır ve kaldırdıklarını listeler: `Fluxer · Hoshi` otomasyonu, botun `fluxer` aracı ve oturumu, eklentinin ayarları, bot token'ı, imza sırrı, MCP oturumları, sahipler ve bekleyen eşleştirme kodu.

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

- **Eşleştirme:** `fluxer-setup` (ya da `fluxer-setup owner`) tek kullanımlık bir kod üretir. Kod 10 dakika geçerlidir; 5 hatalı denemede geçersiz olur. Kodu doğru gönderen ilk kişi sahip olur ve DM izin listesine (`dmAllowedUsers`) eklenir. Kod beklenirken DM'ler yalnız eşleştirme için kullanılır ve kod hiçbir zaman ajana giden metne girmez.
- **Kodu DM ile gönderin.** Bir kanalda bottan bahsederek göndermek de çalışır, ama o kanaldaki herkes kodu görür ve 10 dakika içinde sizden önce kullanabilir.
- **Araçlar:** `fluxer_admin_list` (kanalları ve üyeleri listeler), `fluxer_channel_create`, `fluxer_channel_edit`, `fluxer_role_set`, `fluxer_pin`, `fluxer_message_remove`, `fluxer_invite_create`.
- **Yetki:** Ajan bu araçları yalnız sahibin gönderdiği bir mesajla uyandığında kullanabilir. O uyandırmayla kısa ömürlü bir `admin_grant` gelir; izin o mesaja ve o yazara bağlıdır. Başka birinin mesajı, başka bir mesajın izni ya da süresi geçmiş bir izin reddedilir.
- Fluxer bir işlemi 403 ile reddederse araç hangi iznin eksik olduğunu söyler.

## Ad ve avatar

Bot, `--bot` ile seçilen Orca botunun adını (`bot.json` içindeki `name`) ve avatarını (`avatar.png`) her Fluxer sunucusunda kendi sunucu profiline uygular.

- Kurulumda, Orca botunun adı ya da avatarı değiştiğinde kendiliğinden ve `fluxer-setup identity` ile çalışır. Hiçbir şey değişmediyse Fluxer'a istek gitmez. Fluxer'ın 30 dakikada 25 avatar değişikliği sınırına uyulur.
- Bir sunucuda `CHANGE_NICKNAME` izni yoksa ya da Fluxer örneğinde sunucu başına profil kapalıysa özet bunu söyler.
- Botun genel profili API'yle değiştirilemez; elle: Fluxer → User Settings → Developer → Applications → botunuzun uygulaması → Bot profile.

## Uyandırma ve DM'ler

Bot şu durumlarda Orca botunu uyandırır: bottan bahsedildiğinde, botun mesajına yanıt verildiğinde, botun takip ettiği bir konuya yazıldığında ve DM geldiğinde. Dakikada en çok 30 uyandırma yapılır; aynı mesaj iki kez işlenmez.

- **DM'ler:** `dmAllowedUsers` doluysa yalnız listedeki kullanıcıların DM'leri botu uyandırır. Liste boşsa herkesin DM'i kabul edilir. Sahip eşleşince listeye eklenir.
- **`webhook.call` ve Orca Cloud:** Uyandırma Orca Cloud üzerinden gider. Her isteğin gövdesi (Fluxer mesajı ve yazarı) bulutta 7 gün tutulur. Bunu istemiyorsanız panelden `agent.launch` yolunu seçin; o yol bu bilgisayarda sade bir ajan başlatır, bir Orca botu değil.
- Ajana yanıtını `fluxer_post` ile `reply_to` vererek aynı konuya yazması söylenir. 👀 iletildiğini, ✅ yanıtlandığını gösterir.

Ajan araçları: `fluxer_find`, `fluxer_read`, `fluxer_post` (konu açma, 4000 karakterde bölme, en çok 10 MB dosya), `fluxer_react`, `fluxer_edit` ve `fluxer_delete` (yalnız botun kendi mesajları), `fluxer_leave_thread`.

## Güvenlik

- Bot token'ı ve imza sırrı yalnız işletim sisteminin anahtar deposunda tutulur (macOS Anahtar Zinciri, Windows DPAPI, Linux Secret Service). Anahtar deposu yoksa eklenti kaydetmeyi reddeder. Ajanlar token'ı hiç görmez.
- MCP sunucusu ve kurulum ucu yalnız `127.0.0.1:39271` üzerinde dinler; loopback olmayan `Host` ya da `Origin` başlıklı istekleri reddeder. MCP çağrıları OAuth (PKCE) ister; diskte yalnız token karmaları tutulur.
- Kurulum ucu her istekte bir kurulum kodu ister. Kod HTTP yanıtında dönmez, yalnız eklenti günlüğüne yazılır; `fluxer-setup` onu `orca plugin logs` ile okur ve hiçbir yere yazmaz. Kod 10 dakika geçerlidir, 5 hatalı denemede geçersiz olur.

## Sorun giderme

| Belirti | Çözüm |
| --- | --- |
| `The Fluxer plugin does not answer at …` | Eklenti kurulu ve açık mı: `orca plugin list`. Kapalıysa `orca plugin enable barisdemirhan.fluxer`. Eklenti uzak sunucudaysa `--environment` ile `--ssh` verin. |
| `The plugin runs on <ad>; … Pass --ssh <host>` | Uzak sunucu için tünel gerekir: `--ssh <sunucu>` ekleyin ya da komutu o sunucuda çalıştırın. |
| `no OS keyring` | Sunucuda anahtar deposu yok. Linux'ta Secret Service (örneğin `gnome-keyring`) kurun. |
| `Fluxer did not connect: …` | Token yanlış ya da sunucu adresi hatalı. Komutu yeniden çalıştırın; yeni token'ı ister. `--server` adresini kontrol edin. |
| `The setup code did not show up in the plugin log` | `orca plugin logs barisdemirhan.fluxer` çalışıyor mu bakın; eklentiyi `orca plugin restart barisdemirhan.fluxer` ile yeniden başlatın. |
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

`src/setup-cli.test.ts`, `fluxer-setup` komutunu uçtan uca dener: ilk kurulum, yarıda kesilip yeniden çalıştırma, sıfırlama ve sıfırlamadan sonra yeniden kurulum. Token, imza sırrı, webhook adresi ve kurulum kodunun hiçbir çıktıya, günlüğe ya da ajana giden metne sızmadığını da doğrular.

Eklenti `@fluxerjs/core` yerine kendi küçük istemcisini kullanır: Node 22'nin yerleşik `WebSocket` ve `fetch` API'leri gateway ve REST için yetiyor, hız sınırları ve yeniden deneme eklentinin kurallarına göre uygulanıyor. Başka bir projeden kod kopyalanmadı.

## Bilinen sınırlar

- MCP portu 39271 sabittir; çakışırsa sunucu başlamaz.
- Orca masaüstü uygulaması uzak sunucudaki eklentinin panelini göstermez ([docs/upstream-issue-draft.md](docs/upstream-issue-draft.md)); kurulum bu yüzden `fluxer-setup` ile yapılır.
- Kurulum kodu eklenti günlüğüne yazılır; Orca sunucusunun günlüklerini okuyabilen biri onu 10 dakika içinde kullanabilir.
- `webhook.call` yolunda mesaj gövdeleri 7 gün Orca Cloud'da kalır.
- Eklenti tek bir bot token'ı tutar.

## Lisans

MIT
