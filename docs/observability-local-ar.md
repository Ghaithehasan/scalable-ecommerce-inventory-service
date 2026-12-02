# المتطلب السادس | المراقبة وتتبع الطلبات

## تشغيل المشروع

افتح PowerShell من مجلد `inventory-service` وشغّل Docker Desktop.

```powershell
npm.cmd run observability:up
```

الأمر يبني صور التطبيقين ويشغّل ملفات Compose الثلاثة `compose.local.yaml` و`compose.scaling.yaml` و`compose.observability.yaml`. يفعّل مقاييس RabbitMQ داخل حاويته الحالية. إذا الصور مبنية مسبقًا شغّل `npm.cmd run observability:up -- --no-build`.

| الأداة | الرابط المحلي | ماذا تعرض |
|---|---|---|
| Grafana | http://127.0.0.1:3100/d/ecommerce-observability | اللوحة بأربع رسوم |
| Prometheus | http://127.0.0.1:9090/targets | حالة السحب من كل نسخة API ومن RabbitMQ |
| Prometheus Alerts | http://127.0.0.1:9090/alerts | حالة قواعد التنبيه |
| Alertmanager | http://127.0.0.1:9093 | التنبيهات التي وصلت من Prometheus |
| Mailpit | http://127.0.0.1:8025 | رسائل التنبيه وإيميلات الأوردرات التجريبية |

تعمل النسخ الثلاث خلف Nginx مثل المتطلب الخامس. Prometheus يقرأ `/metrics` من كل نسخة على المنفذ الداخلي `9464` كل خمس ثوانٍ، ويقرأ طول طابور `orders.email` من RabbitMQ. تظهر على اللوحة أعداد الطلبات لكل نسخة منذ تشغيلها، وزمن الاستجابة p95 بالميلي ثانية، ومعدل ردود 5xx، والرسائل المنتظرة أو التي وصلت إلى عامل ولم تُؤكَّد بعد. طلبات `/health` مستبعدة من عدّ طلبات المستخدمين.

## العرض أمام الأستاذ

افتح Grafana وPrometheus Alerts وMailpit، ثم شغّل هذا الأمر من داخل `inventory-service`. يعتمد على حساب العميل والمدير من الـperformance seed المحلي، ومنتج فعّال فيه ثماني قطع متاحة على الأقل.

```powershell
npm.cmd run observability:verify
```

1. يرسل k6 نحو 600 طلب `GET /categories` عبر Nginx، بمعدل 20 طلبًا بالثانية لمدة 30 ثانية. راقب خطوط النسخ الثلاث وp95 في Grafana.
2. يوقف السكربت العمّال الثلاثة وينشئ ثمانية أوردرات محلية. عندما يتجاوز عدد الرسائل المنتظرة خمسة لمدة 20 ثانية يتحول `OrderEmailQueueBacklog` من `Pending` إلى `Firing`، وتصلك رسالته على Mailpit. بعد رجوع العمال يُفرّغ الطابور ويصل تنبيه `Resolved`.
3. يتتبّع السكربت أحد الأوردرات عبر الـAPI وInventory والـWorker. ثم يوقف Inventory ويرسل طلبات إنشاء أوردر، فترجع `503`. يتحول `ApiHighFailureRatio` إلى `Firing` عندما تتجاوز حصة أخطاء 5xx نسبة 5% لمدة 15 ثانية، مع عشرة طلبات على الأقل في الدقيقة المقاسة. هذا الحد يمنع طلبًا فاشلًا منفردًا من إطلاق الإنذار.
4. يفحص السكربت سجلات تسجيل الدخول للتأكد من وجود الحدث بصيغة JSON ومن غياب كلمة مرور الديمو والـJWT. يعيد تشغيل الخدمات التي أوقفها ويلغي أوردرات الاختبار ليحرّر كمياتها عبر الـAPI.

التقرير المحلي ينحفظ في `performance/observability-results/`. فيه عدد الطلبات لكل نسخة، وp95، ونتيجة التنبيهين، وسطور التتبّع، وأرقام الأوردرات التجريبية الملغاة. خلي نافذة Grafana على آخر خمس دقائق خلال العرض.

لتشغيل الحمل وحده دون إيقاف أي خدمة استخدم الأمر التالي. يمكنك تغيير `OBS_LOAD_RATE` و`OBS_LOAD_DURATION`.

```powershell
docker compose -f compose.local.yaml -f compose.scaling.yaml -f compose.observability.yaml run --rm --no-deps -T -e OBS_LOAD_RATE=20 -e OBS_LOAD_DURATION=30s k6-observability
```

## قراءة سجل أوردر واحد

بعد `POST /orders` في Postman، انسخ الهيدر `X-Correlation-Id` من الاستجابة وشغّل الأمر التالي بعد استبدال القيمة.

```powershell
npm.cmd run observability:trace -- REPLACE_WITH_CORRELATION_ID
```

الـAPI يولّد UUID لكل طلب ويمرّره في metadata طلب gRPC. إذا انحفظ الأوردر، ينحفظ نفس المعرّف في JSON الخاص بالـOutbox. عند إرسال رسالة الإيميل يوضع في خاصية RabbitMQ ‏`correlationId`، وتبقى الخاصية موجودة عند إعادة المحاولة أو الانتقال إلى DLQ. ابحث عن نفس `correlation_id` في أحداث الحجز، وإنشاء الأوردر، ونشر الرسالة، وإرسال الإيميل.

حقول السجل الأساسية هي `timestamp` و`level` و`service` و`replica` و`event` و`correlation_id`. السجلات تضيف حقولًا محددة حسب الحدث مثل حالة HTTP أو رقم الأوردر. طلبات تسجيل الدخول تسجّل اسم المسار وحالة الاستجابة والمدة. السجل ما بيطبع جسم الطلب، هيدر Authorization، رابط الاتصال، أو رسالة الاستثناء الخام.
