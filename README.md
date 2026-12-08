# orca-plugins

[Orca](https://github.com/stablyai/orca) için eklentiler ve bu eklentilerin kataloğu. Eklentiler resmî Orca (1.4.299 ve sonrası) ile çalışır; özel bir derleme gerekmez.

## Kataloğu eklemek

1. Orca'da **Ayarlar → Eklentiler → ⋯ → Katalog kaynakları…** bölümünü açın.
2. Şu Git adresini ekleyin: `https://github.com/barisdemirhan/orca-plugins.git` (dal: `main`).
3. Listeden kurmak istediğiniz eklentiyi seçin. Orca kurulumda eklentinin istediği izinleri gösterir.

CLI'dan eklemek için: `orca plugin catalog add barisdemirhan/orca-plugins`. Orca, katalog ilk eklendiğinde onay ister.

## Eklentiler

| Eklenti | Katalog kimliği | Açıklama |
| --- | --- | --- |
| [Fluxer](plugins/fluxer/README.md) | `barisdemirhan.fluxer` | Bir Fluxer botuyla Slack'e benzer çalışma: mesaj okuma ve yazma, tepkiler, bahsedilince ajanı uyandırma. |

Katalog `orca-catalog.json` dosyasındadır. Her sürüm girdisi `orca plugin release-entry plugins/<eklenti>` ile üretilir ve bir commit'e sabitlenir.
