# QuantPulse — Kendi Kendini Geliştiren Teknik Kripto Paper Botu

Çoklu zaman dilimi (`15m`, `1h`, `4h`, `1d`) teknik analiz, gerçekçi komisyon/kayma simülasyonu, Bayesian deneyim öğrenme ve Walk-Forward (In-Sample / Out-of-Sample) overfitting korumasıyla 1 yıllık uzun vadeli paper trading değerlendirme sistemi.

## Canlı Takip Paneli
- **Web Paneli:** https://quantpulse-crypto-bot-277183704802.europe-west2.run.app
- **7/24 Otomatik Zamanlayıcı:** `.github/workflows/paper-bot-cron.yml` her 15 dakikada bir `/api/cron/tick` ucunu tetikleyerek tarayıcınız ve bilgisayarınız kapalıyken bile tarama, SL/TP/Trailing Stop takibi ve deneyim kaydını sürdürür.
- **1 Yıllık Kesintisizlik Koruması:** `.github/workflows/keepalive.yml` her ayın 1'inde otomatik keepalive kaydı atarak GitHub'ın 60 günlük hareketsizlik duraklatmasını engeller.

## Lokal veya VPS Sunucuda Çalıştırma

```bash
npm install
# Tek seferlik tarama:
npm run bot:cli -- --once

# 7/24 her 15 dakikada bir lokal/VPS çalışma:
npm run bot:cli -- --interval-min=15
```
