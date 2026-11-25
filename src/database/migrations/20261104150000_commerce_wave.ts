import type { Knex } from 'knex';

const APP = 'app';

/*
 * Wave 6 (EIV / PRM / LOY / CRM / SAL / POS hooks):
 *
 * EIN
 *  - ein_policy: ONE row, the retry backoff (BR-EIV-05, SRS 30 s .. 30 min) and
 *    the archive retention years (BR-EIV-11, 5 by default, per country).
 *  - ein_rejection_reason_catalog (FR-EIV-013): composite key (country, raw code).
 *    The documents view maps last_error_code through it; seeded for JO / SA / EG.
 *  - ein_document_archive (FR-EIV-018): append-only marker of an accepted
 *    document (content hash + retention date). ein_documents rows are already
 *    undeletable and immutable once accepted, so the archive never copies them.
 * PRM
 *  - prm_points_grants (FR-PRM-011): the points effects (x2, bonus) of the
 *    promotions of an order, read by LOY when it earns the invoice points.
 *  - prm_gift_lines (FR-PRM-010): the real order line of a free gift and what the
 *    accounting needs (cost, tax by policy, entry ids).
 *
 * No new sequences (uuid keys), so nothing to grant to the runtime role.
 */

type Reason = [
  code: string,
  category: string,
  messageAr: string,
  actionAr: string,
  messageEn: string,
  actionEn: string,
  retryable: boolean,
];

/* raw codes every country adapter can produce (core EIN_* codes) */
const SHARED: Reason[] = [
  [
    'EIN_AUTH_FAILED',
    'credential_error',
    'فشلت مصادقة الجهة الضريبية: بيانات الاعتماد غير صحيحة أو منتهية.',
    'حدّث بيانات الاعتماد في إعدادات الفوترة الإلكترونية للدولة ثم أعد المحاولة.',
    'The authority refused the credentials.',
    'Update the credentials in the e-invoicing country settings and retry.',
    true,
  ],
  [
    'EIN_CREDENTIALS_MISSING',
    'credential_error',
    'بيانات اعتماد الجهة الضريبية غير مُدخلة.',
    'أدخل بيانات الاعتماد المطلوبة في إعدادات الدولة ثم أعد المحاولة.',
    'The authority credentials are not entered.',
    'Enter the credentials in the country settings and retry.',
    false,
  ],
  [
    'EIN_NETWORK_ERROR',
    'provider_outage',
    'تعذر الاتصال بالجهة الضريبية (انقطاع شبكة أو مهلة منتهية).',
    'لا إجراء مطلوب: يعيد النظام المحاولة تلقائيًا. تحقق من الاتصال بالإنترنت إن طال الانقطاع.',
    'The authority could not be reached (network or timeout).',
    'Nothing to do: the system retries automatically. Check the internet connection if it lasts.',
    true,
  ],
  [
    'EIN_AUTHORITY_UNAVAILABLE',
    'provider_outage',
    'خدمة الجهة الضريبية غير متاحة مؤقتًا.',
    'لا إجراء مطلوب: تُعاد المحاولة تلقائيًا بتأخير متزايد.',
    'The authority service is temporarily unavailable.',
    'Nothing to do: the system retries with a growing delay.',
    true,
  ],
  [
    'EIN_REJECTED',
    'data_error',
    'رفضت الجهة المستند دون رمز خطأ محدد.',
    'افتح الرد الخام للجهة في تفاصيل المستند، صحّح البيانات، ثم أعد الإرسال.',
    'The authority rejected the document without a specific code.',
    'Open the raw authority answer in the document details, fix the data and resubmit.',
    false,
  ],
  [
    'EIN_VALIDATION_FAILED',
    'schema_error',
    'فشل التحقق المحلي من المستند قبل الإرسال.',
    'راجع حقول التحقق المذكورة في رسالة الخطأ وصحح بيانات البيع أو إعدادات الدولة.',
    'The document failed the local validation before sending.',
    'Check the fields named in the error message and fix the sale data or the country settings.',
    false,
  ],
  [
    'EIN_MAX_ATTEMPTS_REACHED',
    'provider_outage',
    'استُنفدت محاولات الإرسال التلقائي.',
    'تحقق من حالة الجهة الضريبية ثم اضغط «إعادة المحاولة» يدويًا.',
    'The automatic attempts were used up.',
    'Check the authority status and press Retry manually.',
    true,
  ],
  [
    'EIN_QR_MISSING',
    'provider_outage',
    'قبلت الجهة المستند لكنها لم تُعد رمز QR.',
    'أعد الاستعلام عن المستند لاحقًا؛ إن استمر ذلك راجع الجهة الضريبية.',
    'The authority accepted the document but returned no QR.',
    'Query the document again later; contact the authority if it persists.',
    true,
  ],
  [
    'EIN_ORIGINAL_NOT_ACCEPTED',
    'sequence_error',
    'إشعار الدائن بانتظار اعتماد الفاتورة الأصلية.',
    'لا إجراء مطلوب: يُرسل الإشعار تلقائيًا بعد اعتماد الفاتورة الأصلية.',
    'The credit note waits for the original invoice to be accepted.',
    'Nothing to do: it is sent after the original is accepted.',
    true,
  ],
  [
    'EIN_ORIGINAL_NOT_FOUND',
    'sequence_error',
    'الفاتورة الأصلية للإشعار غير موجودة في الفوترة الإلكترونية.',
    'أرسل الفاتورة الأصلية يدويًا أولًا ثم أعد إرسال الإشعار.',
    'The original invoice has no e-invoice document.',
    'Submit the original invoice first, then resubmit the credit note.',
    false,
  ],
  [
    'EIN_ORIGINAL_FAILED',
    'sequence_error',
    'الفاتورة الأصلية للإشعار فشلت أو رُفضت.',
    'عالج فشل الفاتورة الأصلية أولًا؛ يُستأنف الإشعار بعدها.',
    'The original invoice failed or was rejected.',
    'Fix the original invoice first; the credit note resumes afterwards.',
    false,
  ],
  [
    'EIN_CREDIT_EXCEEDS_ORIGINAL',
    'data_error',
    'مجموع إشعارات الدائن يتجاوز الفاتورة الأصلية.',
    'راجع مبالغ إشعارات الدائن على هذه الفاتورة.',
    'Credit notes exceed the original invoice.',
    'Review the credit note amounts of this invoice.',
    false,
  ],
];

const JO: Reason[] = [
  [
    'INVALID_SELLER_TIN',
    'credential_error',
    'الرقم الضريبي للبائع غير صالح أو غير مطابق لبيانات الاعتماد المسجَّلة.',
    'تحقق من الرقم الضريبي في إعدادات الفرع.',
    'The seller tax number is invalid or does not match the registered credentials.',
    'Check the tax number in the branch settings.',
    false,
  ],
  [
    'JO_SELLER_TAX_NUMBER',
    'data_error',
    'الرقم الضريبي للبائع مفقود أو غير صالح.',
    'أدخل الرقم الضريبي الصحيح في بيانات المنشأة.',
    'The seller tax number is missing or invalid.',
    'Enter the correct tax number in the company data.',
    false,
  ],
  [
    'JO_SELLER_NAME',
    'data_error',
    'اسم البائع مفقود.',
    'أكمل اسم المنشأة في بياناتها.',
    'The seller name is missing.',
    'Fill in the company name.',
    false,
  ],
  [
    'JO_ACTIVITY_NUMBER',
    'credential_error',
    'رقم تسلسل النشاط (Activity Number) مفقود أو غير صالح.',
    'أدخل رقم النشاط من حسابك في JoFotara ضمن إعدادات الأردن.',
    'The activity number is missing or invalid.',
    'Enter the activity number of your JoFotara account in the Jordan settings.',
    false,
  ],
  [
    'JO_TAXPAYER_TYPE',
    'data_error',
    'نوع المكلف غير صالح.',
    'اختر نوع المكلف الصحيح في إعدادات الأردن.',
    'The taxpayer type is invalid.',
    'Choose the right taxpayer type in the Jordan settings.',
    false,
  ],
  [
    'JO_SCOPE_INVALID',
    'data_error',
    'نطاق الفاتورة (محلي / تصدير / تطوير) غير صالح.',
    'اضبط نطاق الفاتورة في إعدادات الأردن.',
    'The invoice scope is invalid.',
    'Set the invoice scope in the Jordan settings.',
    false,
  ],
  [
    'JO_BUYER_NAME',
    'data_error',
    'اسم المشتري مطلوب لهذه الفاتورة.',
    'أضف اسم العميل على الفاتورة ثم أعد الإرسال.',
    'A buyer name is required for this invoice.',
    'Add the customer name and resubmit.',
    false,
  ],
  [
    'JO_BUYER_ID',
    'data_error',
    'معرّف المشتري مفقود أو غير صالح.',
    'صحّح رقم هوية / رقم ضريبي العميل ثم أعد الإرسال.',
    'The buyer identifier is missing or invalid.',
    'Correct the customer identifier and resubmit.',
    false,
  ],
  [
    'JO_TAX_PERCENT',
    'data_error',
    'نسبة الضريبة غير مقبولة لدى الجهة.',
    'راجع مجموعة الضريبة للصنف وفق نسب ضريبة المبيعات الأردنية.',
    'The tax rate is not accepted.',
    'Review the item tax group against the Jordanian rates.',
    false,
  ],
  [
    'JO_TAX_NOT_ALLOWED',
    'data_error',
    'لا يُسمح بالضريبة لهذا المكلف أو هذه الفاتورة.',
    'راجع نوع المكلف ومجموعات الضريبة.',
    'Tax is not allowed for this taxpayer or invoice.',
    'Review the taxpayer type and tax groups.',
    false,
  ],
  [
    'JO_SPECIAL_TAX',
    'data_error',
    'الضريبة الخاصة غير صالحة.',
    'راجع إعداد الضريبة الخاصة للصنف.',
    'The special tax is invalid.',
    'Review the special tax of the item.',
    false,
  ],
  [
    'JO_LINE_DISCOUNT',
    'data_error',
    'خصم السطر أكبر من قيمته.',
    'صحّح الخصم على سطر الفاتورة.',
    'A line discount is larger than the line.',
    'Correct the discount on the line.',
    false,
  ],
  [
    'JO_NO_LINES',
    'data_error',
    'المستند بلا بنود.',
    'لا يمكن إرسال مستند فارغ؛ راجع البيع.',
    'The document has no lines.',
    'An empty document cannot be sent; review the sale.',
    false,
  ],
  [
    'JO_CREDIT_REASON',
    'data_error',
    'سبب إشعار الدائن مطلوب.',
    'أدخل سبب الإشعار ثم أعد الإرسال.',
    'A credit note reason is required.',
    'Enter the reason and resubmit.',
    false,
  ],
  [
    'JO_CREDIT_REFERENCE',
    'sequence_error',
    'مرجع الفاتورة الأصلية لإشعار الدائن مفقود.',
    'اربط الإشعار بفاتورة معتمدة.',
    'The original invoice reference of the credit note is missing.',
    'Link the credit note to an accepted invoice.',
    false,
  ],
];

const SA: Reason[] = [
  [
    'SA_DUPLICATE',
    'duplicate',
    'أُرسل هذا المستند مسبقًا إلى هيئة الزكاة (ZATCA).',
    'لا تُعد الإرسال؛ استعلم عن حالة المستند الأصلي.',
    'This document was already sent to ZATCA.',
    'Do not resend; check the status of the original.',
    false,
  ],
  [
    'SA_CSID_MISSING',
    'credential_error',
    'شهادة CSID غير متوفرة؛ لم تكتمل عملية التسجيل (Onboarding).',
    'أكمل خطوات التسجيل مع ZATCA في إعدادات السعودية.',
    'The CSID is missing; onboarding is not complete.',
    'Complete the ZATCA onboarding in the Saudi settings.',
    false,
  ],
  [
    'SA_ONBOARDING_REJECTED',
    'credential_error',
    'رفضت ZATCA طلب التسجيل.',
    'راجع رمز OTP وبيانات الطلب ثم أعد التسجيل.',
    'ZATCA rejected the onboarding request.',
    'Check the OTP and the request data and onboard again.',
    false,
  ],
  [
    'SA_ONBOARDING_REFUSED',
    'credential_error',
    'رُفض طلب شهادة الإنتاج.',
    'تأكد من اجتياز فحص الامتثال ثم أعد الطلب.',
    'The production certificate request was refused.',
    'Make sure the compliance check passed and request again.',
    false,
  ],
  [
    'SA_ONBOARDING_INCOMPLETE',
    'credential_error',
    'خطوات التسجيل لم تكتمل.',
    'أكمل التسجيل في إعدادات السعودية.',
    'Onboarding is incomplete.',
    'Finish the onboarding in the Saudi settings.',
    false,
  ],
  [
    'SA_COMPLIANCE_NOT_PASSED',
    'credential_error',
    'لم يجتز النظام فحص الامتثال المطلوب قبل الإنتاج.',
    'شغّل فحص الامتثال وأصلح الأخطاء المعروضة.',
    'The compliance check was not passed.',
    'Run the compliance check and fix the errors shown.',
    false,
  ],
  [
    'SA_CLEARANCE_DISABLED',
    'data_error',
    'التصريح (Clearance) غير مفعّل للمكلف؛ تُرسل الفواتير القياسية بالإبلاغ.',
    'راجع وضع الإرسال (Clearance / Reporting) في إعدادات السعودية.',
    'Clearance is disabled for the taxpayer.',
    'Review the clearance / reporting mode in the Saudi settings.',
    false,
  ],
  [
    'SA_PIH',
    'sequence_error',
    'تسلسل التجزئة السابقة (PIH) غير متسق.',
    'لا تُعدّل المستندات يدويًا؛ أعد الإرسال بالترتيب أو راجع الدعم الفني.',
    'The previous invoice hash chain is inconsistent.',
    'Do not edit documents by hand; resend in order or contact support.',
    false,
  ],
  [
    'SA_ICV',
    'sequence_error',
    'عداد المستندات (ICV) غير متسق.',
    'راجع الدعم الفني قبل إعادة الإرسال.',
    'The invoice counter (ICV) is inconsistent.',
    'Contact support before resending.',
    false,
  ],
  [
    'SA_SELLER_VAT',
    'data_error',
    'الرقم الضريبي للبائع (15 رقمًا) مفقود أو غير صالح.',
    'صحّح الرقم الضريبي في بيانات المنشأة.',
    'The seller VAT number (15 digits) is missing or invalid.',
    'Correct the VAT number in the company data.',
    false,
  ],
  [
    'SA_SELLER_NAME',
    'data_error',
    'اسم البائع مفقود.',
    'أكمل اسم المنشأة.',
    'The seller name is missing.',
    'Fill in the company name.',
    false,
  ],
  [
    'SA_SELLER_ADDRESS',
    'data_error',
    'عنوان البائع غير مكتمل (الشارع، رقم المبنى، الحي، المدينة، الرمز البريدي).',
    'أكمل العنوان الوطني للمنشأة.',
    'The seller address is incomplete.',
    'Complete the national address of the company.',
    false,
  ],
  [
    'SA_BUYER_VAT',
    'data_error',
    'الرقم الضريبي للمشتري غير صالح.',
    'صحّح الرقم الضريبي للعميل.',
    'The buyer VAT number is invalid.',
    'Correct the customer VAT number.',
    false,
  ],
  [
    'SA_BUYER_NAME',
    'data_error',
    'اسم المشتري مطلوب للفاتورة القياسية.',
    'أضف اسم العميل.',
    'A buyer name is required for a standard invoice.',
    'Add the customer name.',
    false,
  ],
  [
    'SA_BUYER_ADDRESS',
    'data_error',
    'عنوان المشتري مطلوب للفاتورة القياسية.',
    'أكمل عنوان العميل.',
    'A buyer address is required for a standard invoice.',
    'Complete the customer address.',
    false,
  ],
  [
    'SA_TAX_RATE',
    'data_error',
    'نسبة الضريبة غير مقبولة.',
    'راجع مجموعة الضريبة للصنف.',
    'The tax rate is not accepted.',
    'Review the item tax group.',
    false,
  ],
  [
    'SA_EXEMPTION_REASON',
    'data_error',
    'سبب الإعفاء أو الصفر مطلوب لهذا السطر.',
    'أدخل رمز سبب الإعفاء في إعداد الضريبة.',
    'An exemption reason is required for this line.',
    'Enter the exemption reason code in the tax setup.',
    false,
  ],
  [
    'SA_CREDIT_REASON',
    'data_error',
    'سبب الإشعار الدائن مطلوب.',
    'أدخل السبب ثم أعد الإرسال.',
    'A credit note reason is required.',
    'Enter the reason and resubmit.',
    false,
  ],
  [
    'SA_CREDIT_REFERENCE',
    'sequence_error',
    'مرجع الفاتورة الأصلية للإشعار مفقود.',
    'اربط الإشعار بفاتورة معتمدة.',
    'The original invoice reference is missing.',
    'Link the credit note to an accepted invoice.',
    false,
  ],
  [
    'SA_CURRENCY',
    'data_error',
    'عملة المستند غير مقبولة.',
    'راجع عملة الفرع وإعدادات الدولة.',
    'The document currency is not accepted.',
    'Review the branch currency and country settings.',
    false,
  ],
  [
    'SA_API_ERROR',
    'provider_outage',
    'أعادت ZATCA خطأ عامًا في الخدمة.',
    'أعد المحاولة لاحقًا؛ راجع الرد الخام إن تكرر.',
    'ZATCA returned a general service error.',
    'Retry later; read the raw answer if it repeats.',
    true,
  ],
  [
    'SA_AUTHORITY_UNAVAILABLE',
    'provider_outage',
    'خدمة ZATCA غير متاحة مؤقتًا.',
    'لا إجراء مطلوب: تُعاد المحاولة تلقائيًا (مهلة الإبلاغ 24 ساعة).',
    'The ZATCA service is temporarily unavailable.',
    'Nothing to do: retried automatically (24 h reporting deadline).',
    true,
  ],
  [
    'SA_CLEARED_COPY_MISSING',
    'provider_outage',
    'اعتمدت ZATCA المستند لكن النسخة المصرَّح بها لم تصل.',
    'استعلم عن المستند مجددًا لاسترجاع النسخة.',
    'ZATCA cleared the document but the cleared copy is missing.',
    'Query the document again to fetch the copy.',
    true,
  ],
  [
    'SA_NO_LINES',
    'data_error',
    'المستند بلا بنود.',
    'راجع البيع.',
    'The document has no lines.',
    'Review the sale.',
    false,
  ],
  [
    'SA_LINE_QTY',
    'data_error',
    'كمية سطر غير صالحة.',
    'صحّح الكمية.',
    'A line quantity is invalid.',
    'Correct the quantity.',
    false,
  ],
  [
    'SA_LINE_PRICE',
    'data_error',
    'سعر سطر غير صالح.',
    'صحّح السعر.',
    'A line price is invalid.',
    'Correct the price.',
    false,
  ],
  [
    'SA_LINE_NAME',
    'data_error',
    'اسم سطر مفقود.',
    'أكمل اسم الصنف.',
    'A line name is missing.',
    'Fill in the item name.',
    false,
  ],
  [
    'SA_LINE_DISCOUNT',
    'data_error',
    'خصم السطر أكبر من قيمته.',
    'صحّح الخصم.',
    'A line discount is larger than the line.',
    'Correct the discount.',
    false,
  ],
  [
    'SA_DATE',
    'data_error',
    'تاريخ المستند غير صالح.',
    'راجع تاريخ البيع.',
    'The document date is invalid.',
    'Review the sale date.',
    false,
  ],
  [
    'SA_CSR_MISSING',
    'credential_error',
    'طلب الشهادة (CSR) غير موجود.',
    'أعد تهيئة التسجيل في إعدادات السعودية.',
    'The certificate request (CSR) is missing.',
    'Restart the onboarding in the Saudi settings.',
    false,
  ],
  [
    'SA_KEY_EXISTS',
    'credential_error',
    'مفتاح التوقيع موجود مسبقًا.',
    'لا حاجة لإنشاء مفتاح جديد؛ تابع التسجيل.',
    'A signing key already exists.',
    'No new key is needed; continue the onboarding.',
    false,
  ],
];

const EG: Reason[] = [
  [
    'EG_DUPLICATE_SUBMISSION',
    'duplicate',
    'أُرسل المستند نفسه إلى مصلحة الضرائب خلال آخر 10 دقائق.',
    'لا تُعد الإرسال الآن؛ استعلم عن حالة المستند.',
    'The same document was sent to the ETA in the last 10 minutes.',
    'Do not resend now; check the document status.',
    false,
  ],
  [
    'BadStructure',
    'schema_error',
    'بنية المستند غير صالحة وفق مخطط المصلحة.',
    'راجع تفاصيل الخطأ (target) وصحّح الحقل المذكور.',
    'The document structure is invalid.',
    'Read the error target and fix the named field.',
    false,
  ],
  [
    'MaximumSizeExceeded',
    'schema_error',
    'حجم الإرسال يتجاوز الحد المسموح.',
    'قسّم الإرسال إلى مستندات أقل.',
    'The submission exceeds the allowed size.',
    'Split the submission.',
    false,
  ],
  [
    'IncorrectSubmitter',
    'credential_error',
    'المُرسل لا يملك صلاحية الإرسال نيابة عن المكلف.',
    'امنح النظام صلاحية الوسيط في بوابة المصلحة أو راجع الرقم الضريبي.',
    'The submitter may not send for the taxpayer.',
    'Grant the intermediary permission in the ETA portal or check the tax id.',
    false,
  ],
  [
    'Forbidden',
    'credential_error',
    'ممنوع: الصلاحيات الحالية لا تسمح بهذا الإرسال.',
    'راجع صلاحيات النظام لدى المصلحة.',
    'Forbidden: the permissions do not allow this submission.',
    'Review the system permissions at the ETA.',
    false,
  ],
  [
    'EG_SIGNER_MISSING',
    'credential_error',
    'أداة التوقيع الإلكتروني غير مهيأة.',
    'اضبط وضع التوقيع وشهادة التوقيع في إعدادات مصر.',
    'The e-signature tool is not configured.',
    'Configure the signer mode and certificate in the Egypt settings.',
    false,
  ],
  [
    'EG_SIGNER_INVALID',
    'credential_error',
    'شهادة التوقيع غير صالحة أو منتهية.',
    'جدّد شهادة التوقيع.',
    'The signing certificate is invalid or expired.',
    'Renew the signing certificate.',
    false,
  ],
  [
    'EG_SIGNER_UNAVAILABLE',
    'provider_outage',
    'خدمة التوقيع غير متاحة مؤقتًا.',
    'تحقق من الرمز / الخدمة المحلية ثم أعد المحاولة.',
    'The signer is temporarily unavailable.',
    'Check the token / local service and retry.',
    true,
  ],
  [
    'EG_CONFIG_MISSING',
    'credential_error',
    'إعدادات مصر ناقصة.',
    'أكمل الحقول المطلوبة في إعدادات مصر.',
    'The Egypt settings are incomplete.',
    'Complete the required Egypt settings.',
    false,
  ],
  [
    'EG_POS_SERIAL',
    'credential_error',
    'الرقم التسلسلي لجهاز نقطة البيع مفقود.',
    'أدخل رقم الجهاز المسجل لدى المصلحة.',
    'The POS serial number is missing.',
    'Enter the device serial registered at the ETA.',
    false,
  ],
  [
    'EG_SELLER_RIN',
    'data_error',
    'الرقم الضريبي للبائع (RIN) مفقود أو غير صالح.',
    'صحّح الرقم الضريبي للمنشأة.',
    'The seller RIN is missing or invalid.',
    'Correct the company tax id.',
    false,
  ],
  [
    'EG_BUYER_REQUIRED',
    'data_error',
    'بيانات المشتري مطلوبة (فاتورة B2B أو تتجاوز الحد).',
    'أضف بيانات العميل ثم أعد الإرسال.',
    'Buyer data is required (B2B or above the limit).',
    'Add the customer data and resubmit.',
    false,
  ],
  [
    'EG_RECEIVER_ID',
    'data_error',
    'معرّف المستلم غير صالح.',
    'صحّح الرقم الضريبي / القومي للعميل.',
    'The receiver id is invalid.',
    'Correct the customer tax / national id.',
    false,
  ],
  [
    'EG_RECEIVER_NAME',
    'data_error',
    'اسم المستلم مفقود.',
    'أضف اسم العميل.',
    'The receiver name is missing.',
    'Add the customer name.',
    false,
  ],
  [
    'EG_RECEIVER_ADDRESS',
    'data_error',
    'عنوان المستلم غير مكتمل.',
    'أكمل عنوان العميل.',
    'The receiver address is incomplete.',
    'Complete the customer address.',
    false,
  ],
  [
    'EG_REFERENCE_UUID',
    'sequence_error',
    'مرجع المستند الأصلي (UUID) مفقود.',
    'اربط الإشعار بمستند معتمد.',
    'The original document reference is missing.',
    'Link the note to an accepted document.',
    false,
  ],
  [
    'EG_REFERENCE_KIND',
    'sequence_error',
    'نوع المستند الأصلي لا يطابق المستند الحالي.',
    'تأكد أن الإشعار يشير إلى فاتورة / إيصال من النوع نفسه.',
    'The original document kind does not match.',
    'Make sure the note points to a document of the same kind.',
    false,
  ],
  [
    'EG_CANCELLED_AT_ETA',
    'data_error',
    'ألغت المصلحة المستند.',
    'أصدر مستندًا جديدًا إن لزم.',
    'The ETA cancelled the document.',
    'Issue a new document if needed.',
    false,
  ],
  [
    'EG_CANCEL_ERROR',
    'provider_outage',
    'تعذر إلغاء المستند لدى المصلحة.',
    'أعد محاولة الإلغاء أو أصدر إشعار دائن.',
    'The cancellation failed at the ETA.',
    'Retry the cancellation or issue a credit note.',
    true,
  ],
  [
    'EG_RECEIPT_ERROR',
    'data_error',
    'رفضت المصلحة الإيصال الإلكتروني.',
    'اقرأ سبب الرفض في الرد الخام وصحح البيانات.',
    'The ETA rejected the e-receipt.',
    'Read the reason in the raw answer and fix the data.',
    false,
  ],
  [
    'EG_INVOICE_ERROR',
    'data_error',
    'رفضت المصلحة الفاتورة الإلكترونية.',
    'اقرأ سبب الرفض في الرد الخام وصحح البيانات.',
    'The ETA rejected the e-invoice.',
    'Read the reason in the raw answer and fix the data.',
    false,
  ],
  [
    'EG_SUBMISSION_ERROR',
    'provider_outage',
    'فشل الإرسال إلى المصلحة.',
    'أعد المحاولة؛ راجع الرد الخام إن تكرر.',
    'The submission to the ETA failed.',
    'Retry; read the raw answer if it repeats.',
    true,
  ],
  [
    'EG_TAX_RATE',
    'data_error',
    'نسبة أو نوع الضريبة غير مقبول.',
    'راجع مجموعة الضريبة للصنف.',
    'The tax rate or type is not accepted.',
    'Review the item tax group.',
    false,
  ],
  [
    'EG_NO_LINES',
    'data_error',
    'المستند بلا بنود.',
    'راجع البيع.',
    'The document has no lines.',
    'Review the sale.',
    false,
  ],
  [
    'EG_LINE_PRICE',
    'data_error',
    'سعر سطر غير صالح.',
    'صحّح السعر.',
    'A line price is invalid.',
    'Correct the price.',
    false,
  ],
  [
    'EG_LINE_QTY',
    'data_error',
    'كمية سطر غير صالحة.',
    'صحّح الكمية.',
    'A line quantity is invalid.',
    'Correct the quantity.',
    false,
  ],
  [
    'EG_LINE_NAME',
    'data_error',
    'اسم سطر مفقود.',
    'أكمل اسم الصنف.',
    'A line name is missing.',
    'Fill in the item name.',
    false,
  ],
  [
    'EG_LINE_DISCOUNT',
    'data_error',
    'خصم السطر أكبر من قيمته.',
    'صحّح الخصم.',
    'A line discount is larger than the line.',
    'Correct the discount.',
    false,
  ],
  [
    'EG_CREDIT_REASON',
    'data_error',
    'سبب الإشعار مطلوب.',
    'أدخل السبب ثم أعد الإرسال.',
    'A reason is required.',
    'Enter the reason and resubmit.',
    false,
  ],
  [
    'EG_CURRENCY',
    'data_error',
    'عملة المستند غير مقبولة.',
    'راجع عملة الفرع وإعدادات الدولة.',
    'The document currency is not accepted.',
    'Review the branch currency and country settings.',
    false,
  ],
  [
    'EG_DATE',
    'data_error',
    'تاريخ المستند غير صالح.',
    'راجع تاريخ البيع.',
    'The document date is invalid.',
    'Review the sale date.',
    false,
  ],
];

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE ${APP}.ein_policy (
      id smallint PRIMARY KEY DEFAULT 1,
      backoff_base_seconds integer NOT NULL DEFAULT 30,
      backoff_max_seconds integer NOT NULL DEFAULT 1800,
      retention_years integer NOT NULL DEFAULT 5,
      retention_by_country jsonb NOT NULL DEFAULT '{}'::jsonb,
      updated_at timestamptz NULL,
      updated_by uuid NULL,
      CONSTRAINT ck_ein_policy_single CHECK (id = 1),
      CONSTRAINT ck_ein_policy_backoff CHECK (
        backoff_base_seconds BETWEEN 5 AND 3600
        AND backoff_max_seconds BETWEEN 5 AND 86400
        AND backoff_max_seconds >= backoff_base_seconds
      ),
      CONSTRAINT ck_ein_policy_retention CHECK (retention_years BETWEEN 1 AND 50)
    );
    INSERT INTO ${APP}.ein_policy (id) VALUES (1);

    CREATE TABLE ${APP}.ein_rejection_reason_catalog (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      country_code varchar(2) NOT NULL,
      error_code varchar(80) NOT NULL,
      category varchar(20) NOT NULL,
      message_ar text NOT NULL,
      message_en text NULL,
      suggested_action_ar text NOT NULL,
      suggested_action_en text NULL,
      is_retryable boolean NOT NULL DEFAULT false,
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_by uuid NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ux_ein_reason_key UNIQUE (country_code, error_code),
      CONSTRAINT ck_ein_reason_country CHECK (country_code ~ '^[A-Z]{2}$'),
      CONSTRAINT ck_ein_reason_category CHECK (category IN (
        'data_error','credential_error','sequence_error','schema_error',
        'duplicate','rate_limit','provider_outage','unknown'))
    );
    CREATE INDEX ix_ein_reason_category ON ${APP}.ein_rejection_reason_catalog (category);

    CREATE TABLE ${APP}.ein_document_archive (
      document_id uuid PRIMARY KEY REFERENCES ${APP}.ein_documents(id) ON DELETE RESTRICT,
      branch_id uuid NOT NULL REFERENCES ${APP}.branches(id) ON DELETE RESTRICT,
      country_code varchar(2) NOT NULL,
      archived_at timestamptz NOT NULL DEFAULT now(),
      archived_by uuid NULL,
      retention_until date NOT NULL,
      content_sha256 varchar(64) NOT NULL
    );
    CREATE INDEX ix_ein_archive_branch ON ${APP}.ein_document_archive (branch_id, archived_at DESC);
    CREATE INDEX ix_ein_archive_retention ON ${APP}.ein_document_archive (retention_until);
    CREATE TRIGGER trg_ein_archive_append_only
      BEFORE UPDATE OR DELETE ON ${APP}.ein_document_archive
      FOR EACH ROW EXECUTE FUNCTION ${APP}.ein_append_only();

    CREATE TABLE ${APP}.prm_points_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      promotion_code varchar(60) NOT NULL,
      kind varchar(20) NOT NULL,
      value numeric(18,4) NOT NULL,
      status varchar(12) NOT NULL DEFAULT 'pending',
      created_at timestamptz NOT NULL DEFAULT now(),
      committed_at timestamptz NULL,
      reversed_at timestamptz NULL,
      CONSTRAINT ck_prm_grant_kind CHECK (kind IN ('points_multiplier','bonus_points')),
      CONSTRAINT ck_prm_grant_status CHECK (status IN ('pending','committed','reversed'))
    );
    CREATE INDEX ix_prm_grants_order ON ${APP}.prm_points_grants (order_id, status);

    CREATE TABLE ${APP}.prm_gift_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES ${APP}.pos_orders(id) ON DELETE RESTRICT,
      line_id uuid NOT NULL REFERENCES ${APP}.pos_order_lines(id) ON DELETE RESTRICT,
      promotion_id uuid NOT NULL REFERENCES ${APP}.prm_promotions(id) ON DELETE RESTRICT,
      promotion_code varchar(60) NOT NULL,
      item_id uuid NOT NULL REFERENCES ${APP}.mnu_items(id) ON DELETE RESTRICT,
      quantity numeric(18,4) NOT NULL,
      full_unit_price numeric(18,4) NOT NULL DEFAULT 0,
      tax_policy varchar(20) NOT NULL DEFAULT 'zero_rated_gift',
      status varchar(12) NOT NULL DEFAULT 'pending',
      post_seq integer NOT NULL DEFAULT 0,
      cost_amount numeric(18,4) NULL,
      tax_amount numeric(18,4) NULL,
      cost_by_class jsonb NULL,
      journal_entry_id uuid NULL,
      reversal_entry_id uuid NULL,
      created_by uuid NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      committed_at timestamptz NULL,
      updated_at timestamptz NULL,
      CONSTRAINT ck_prm_gift_status CHECK (status IN ('pending','committed','removed','declined')),
      CONSTRAINT ck_prm_gift_policy CHECK (
        tax_policy IN ('zero_rated_gift','tax_on_cost','tax_on_full_price')),
      CONSTRAINT ck_prm_gift_qty CHECK (quantity > 0)
    );
    CREATE UNIQUE INDEX ux_prm_gift_line_live ON ${APP}.prm_gift_lines (line_id)
      WHERE status IN ('pending','committed');
    CREATE INDEX ix_prm_gift_order ON ${APP}.prm_gift_lines (order_id, status);
  `);

  const rows: Record<string, unknown>[] = [];
  const add = (country: string, list: Reason[]): void => {
    for (const [
      code,
      category,
      messageAr,
      actionAr,
      messageEn,
      actionEn,
      retryable,
    ] of list) {
      rows.push({
        country_code: country,
        error_code: code,
        category,
        message_ar: messageAr,
        message_en: messageEn,
        suggested_action_ar: actionAr,
        suggested_action_en: actionEn,
        is_retryable: retryable,
      });
    }
  };

  for (const country of ['JO', 'SA', 'EG']) add(country, SHARED);

  add('JO', JO);
  add('SA', SA);
  add('EG', EG);

  for (let i = 0; i < rows.length; i += 50) {
    await knex('ein_rejection_reason_catalog')
      .withSchema(APP)
      .insert(rows.slice(i, i + 50))
      .onConflict(['country_code', 'error_code'])
      .ignore();
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    DROP TABLE IF EXISTS ${APP}.prm_gift_lines;
    DROP TABLE IF EXISTS ${APP}.prm_points_grants;
    DROP TABLE IF EXISTS ${APP}.ein_document_archive;
    DROP TABLE IF EXISTS ${APP}.ein_rejection_reason_catalog;
    DROP TABLE IF EXISTS ${APP}.ein_policy;
  `);
}
