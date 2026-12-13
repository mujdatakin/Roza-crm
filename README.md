# Roza CRM — Faz 1 çekirdek (v0.12)

Eğitim kurumları için aday (öğrenci adayı) takip sistemi. Node.js + Express + PostgreSQL, sunucu taraflı sayfalar (EJS).

## Bu sürümde olanlar
- E-posta veya kullanıcı adı + şifre ile giriş (bcrypt hash, oturumlar veritabanında)
- Roller: **Genel Yönetici** (tüm şubeler), **Şube Müdürü** (bağlı olduğu şubeler), **Danışman** (kendisine atananlar)
- Şubeler (Yönetici > Şubeler): ad, **il** ve **tür** (Dershane / Okul); il bazında sıralı, düzenlenebilir. Eski veriler ilk açılışta otomatik "Merkez" şubesine bağlanır.
- **Çoklu şube (v0.10):** yönetici bir danışmanı veya müdürü birden fazla şubeye bağlar (Kullanıcılar > şube kutucukları). Müdür bağlı olduğu tüm şubeleri görür ve dağıtır; çok şubeli danışman yeni adayda şubeyi seçer. Kişi bir şubeden çıkarılırsa o şubedeki adayları ve bekleyen görevleri ana şubesine geçer.
- Şube havuzu: atanmamış adaylar. Yönetici listeyi bir şubeye (veya dosyadaki Şube sütununa göre) yükler, müdür dağıtır.
- Serbest dağıtım (yönetici ve müdür): listeden tek tek seçip birine atama, kişi başı adet girerek dağıtma, eşit dağıtma.
  Müdür yalnızca kendi şubesindeki kişi ve adaylarla işlem yapabilir. Her atama aday geçmişine işlenir.
- Kullanıcı yönetimi: ekleme, şifre sıfırlama, pasife alma (silme yok; pasif kişinin açık oturumu hemen düşer)
- Eğitim programı listesi yönetici tarafından düzenlenir (pasife alınan program eski kayıtlarda kalır)
- Aday formu: öğrenci ad soyad, veli ad soyad, sınıf (1–12 / Mezun), YKS alanı (SAY/EA/SÖZ, sadece YKS), program türü (Sadece TYT / YKS Programı / Belirli Dersler / Birebir Ders + dersler), telefon, e-posta, program, kaynak, durum, not, sonraki hatırlatma
- Mükerrer telefon koruması: yazarken anlık uyarı + kaydederken sunucu kontrolü + veritabanı kısıtı.
  `0532 111 22 33`, `+90 532 111 2233`, `5321112233` aynı numara sayılır.
- Görüşme geçmişi: silinmeyen, en yenisi üstte zaman çizelgesi; yeni görüşme adayın durumunu günceller
- Danışman sadece kendi adaylarını görür/düzenler; mükerrer uyarısı tüm kurumu tarar
- Toplu yükleme (Yönetici > Toplu Yükleme): Excel (.xlsx) veya CSV (UTF-8 ya da Türkçe Windows-1254) dosyası,
  sütun eşleştirme önizlemesi, hatalı/mükerrer satır raporu, seçilen danışmanlara sırayla eşit dağıtım.
  Eşleşmeyen sütunlar (okul, puan, burs oranı...) adayda "ek bilgi" olarak saklanır. 5.000 satır 1 saniyenin altında işlenir.
- Sistemde zaten kayıtlı numaralar yüklemede eklenmez; mevcut danışmanında kalır, geçmişine not düşülür.
- Toplu yeniden dağıtım: aday listesinde filtrelenen tüm adaylar seçilen kişilere eşit dağıtılabilir
- Liste filtresi (öğrenci/veli adı, telefon, durum, sınıf, program, kaynak, yükleme listesi, danışman, hiç görüşülmemiş), sayfalama
- Mobil uyumlu arayüz
- Çok kurumlu yapı: her tablo `organization_id` taşır; kurumlar birbirinin verisini görmez

- Giriş sonrası ilk sayfa Haber Akışı. Yönetici, müdür ve danışmanlar başlıksız düz mesaj yazabilir (tebrik, motivasyon); yönetici danışman bazında bu yetkiyi kapatabilir.
- Haber Akışı (tüm şubeler): aday "Kesin Kayıt Oldu" olunca otomatik duyuru (soyadın baş harfi, telefon yok, aday başına bir kez);
  genel yönetici tüm şubelere veya tek şubeye duyuru yazar (Genel / Fiyat / Kampanya etiketi, sabitleme), şube müdürü kendi şubesine yazar;
  okunmamış duyuru rozeti, bugün / bu hafta şube kayıt sıralaması. Kaldırılan gönderi silinmez, gizlenir.

- Görevler (/tasks): Geciken (kırmızı), Bugün, Yaklaşan. Hatırlatma tarihi girilince görev kendiliğinden açılır; tarih değişirse eskisi iptal olur.
  Görev "Tamamla" ile görüşme notu adayın geçmişine işlenir; aday sayfasından görüşme girilince vadesi gelmiş görevler de kapanır.
  Yönetici/müdür görev atar; numara kayıtlıysa adaya bağlanır, değilse görev tamamlanınca aday kaydı açılır. Menüde görev rozeti.

- Kesin kayıt formu: aday "Kesin Kayıt Oldu" durumuna yalnızca bu formla geçer (görüşme, görev ve yeni aday formları buraya yönlendirir).
  Dönem, program/tür, liste fiyatı, burs/indirim % (bursluluk listesindeki oran önerilir), ek indirim, net tutar, peşinat,
  taksit sayısı (en çok 36), ilk taksit tarihi, ödeme yöntemi, sözleşme no. Taksit planı otomatik ve canlı hesaplanır
  (kuruş farkı son taksitte). Aday sayfasında kayıt özeti ve ödeme planı. Tutarlar haber akışında görünmez.

## v0.11: onaylanan kararlar (açık sorular ve KVKK dokümanı)
- **Devir (A1):** Üzerinde aday veya bekleyen görev olan kişi, devredilecek kişi ya da şube havuzu seçilmeden pasife alınamaz. Her devir aday geçmişine sistem notu olarak yazılır.
- **Mükerrer (A2):** Uyarıda danışman, şube, son görüşme ve durum görünür. "Sahibine bildir" düğmesi kaydın sorumlusuna (havuzdaysa şube müdürüne) hemen görev açar (kişi başı günde bir). Genel yönetici gerekçe yazarak aynı numarayla **kardeş kaydı** açabilir.
- **Kaynaklar (A3):** Yönetici > Kaynaklar: ekle, adını değiştir, pasife al (silinmez). Durum listesi sabittir.
- **Giriş güvenliği (A5):** 5 hatalı denemede 15 dakika kilit (yönetici açabilir). "Şifremi unuttum": 30 dakika geçerli, tek kullanımlık e-posta bağlantısı (`SMTP_URL`, `MAIL_FROM`, `BASE_URL`; SMTP yoksa bağlantı sunucu günlüğüne yazılır). İki adımlı doğrulama (Google/Microsoft Authenticator, QR ile kurulum): herkes açabilir; canlıda (`NODE_ENV=production`) genel yönetici için zorunlu (`REQUIRE_ADMIN_2FA=0/1` ile değiştirilebilir). Telefonunu kaybedenin doğrulamasını yönetici sıfırlar. Pasif kullanıcının oturumu anında düşer.
- **KVKK:** Aday formunda aydınlatma (tarih otomatik, kanal zorunlu) ve ticari ileti izni; izin değişikliği geçmişe yazılır. Not alanlarında özel nitelikli veri uyarısı. Aday sayfası her açılışta erişim kaydına yazılır; yönetici "KVKK işlemleri" bölümünde kimin baktığını görür, ilgili kişi verisini JSON indirir ve adayı anonimleştirir. `npm run retention` (günde bir, cron): kesin kayıt olmayan ve 2 yıldır (`RETENTION_YEARS`) hareketsiz adaylar anonimleşir. Sunucu Türkiye'de barındırılmalı.

## v0.12: Yönetici paneli (/dashboard)
- Bugün / bu hafta / bu ay toplam görüşme ve kesin kayıt sayıları.
- Dönem seçimi (bugün, bu hafta, bu ay, son 30 gün, tarih aralığı) ve şube filtresi: yeni aday, görüşme (farklı aday sayısıyla), kesin kayıt, dönüşüm oranı, geciken görev, havuz.
- **Dönüşüm oranı (karar A6):** dönemde sisteme giren adaylardan bugüne kadar kesin kayda dönenlerin oranı. Aday bazında "dönemde atanma" zamanı ayrıca tutulmadığı için adayın kayıt tarihi ve şu anki danışmanı esas alınır.
- Danışman performans tablosu (görüşme, aranan aday, kesin kayıt, yeni aday, dönüşüm %, geciken görev) ve şube tablosu.
- En çok talep gören programlar (dönemde gelen adaylar, yanında kesin kayıt sayısı).
- Genel yönetici tüm şubeleri, şube müdürü kendi şubelerini, danışman "Özetim" olarak sadece kendi sayılarını görür.
- Aday listesinde kayıt tarihi aralığı filtresi.

## Henüz yok (sonraki adımlar)
Taksit tahsilatı (karar: Faz 1'de yok), SMS (Faz 2), kayıt iptali.

## En kolay deneme (Docker Desktop)
1. [Docker Desktop](https://www.docker.com/products/docker-desktop/) kurun ve açın.
2. Bu klasörde Windows'ta `baslat-windows.bat`, Mac'te `baslat-mac.command` dosyasına çift tıklayın (ya da `docker compose up --build`).
3. Tarayıcıda http://localhost:3000 açılır. Giriş: `admin@roza.test` / `demo12345` (diğer demo kullanıcıları: mudur@, bal@, deniz@, ebru@, can@, elif@roza.test, aynı şifre).
Veriler bilgisayarda Docker'ın içinde kalır; sıfırlamak için `docker compose down -v`.

## Kurulum
```bash
npm install
export DATABASE_URL=postgres://kullanici:sifre@localhost:5432/crm
export SESSION_SECRET=uzun-rastgele-bir-deger
ORG_NAME="Roza Eğitim Grubu" ORG_SLUG=roza ADMIN_NAME="Ad Soyad" \
ADMIN_EMAIL=yonetici@rozaegitim.com ADMIN_PASSWORD='guclu-sifre' npm run seed
npm start   # http://localhost:3000
```
Canlıda `NODE_ENV=production` verin (çerez yalnızca HTTPS'te gönderilir).

Deneme verisi (Roza'nın 13 birimi, örnek kullanıcılar ve adaylar, şifre `demo12345`): `npm run demo`.

## Test
```bash
createdb crm_test
npm test    # TEST_DATABASE_URL ile farklı veritabanı verilebilir; test veritabanını sıfırlar; adı _test ile bitmeyen veritabanında çalışmaz
```
