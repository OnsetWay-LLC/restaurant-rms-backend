/*
 * B43: the free texts of each country (required from the restaurant, legal
 * dates, notes) in English and Arabic, from the frontend team (2026-12-08).
 * The English lines are the ones the countries list already returned; the
 * source tags [OFF]/[SEC]/[MEM]/[CONFLICT] stay at the end of the line.
 * Other languages: the frontend falls back to English.
 */
export interface CountryTextsI18n {
  required_from_restaurant_i18n: Record<string, string[]>;
  legal_dates_i18n: Record<string, string[]>;
  notes_i18n: Record<string, string[]>;
}

export const COUNTRY_TEXTS: Record<string, CountryTextsI18n> = {
  AE: {
    required_from_restaurant_i18n: {
      en: [
        'Appoint an accredited service provider (ASP) in EmaraTax (the taxpayer starts the appointment, not the ASP)',
        'The 15-digit TRN; the Peppol participant id is 0235 + the first 10 digits (TIN)',
      ],
      ar: [
        'تعيين مزوّد خدمة معتمد (ASP) عبر منصة EmaraTax (المكلّف هو من يبدأ التعيين، لا المزوّد)',
        'رقم التسجيل الضريبي (TRN) المكوّن من 15 رقماً؛ ومعرّف المشارك في Peppol هو 0235 متبوعاً بأول 10 أرقام (TIN)',
      ],
    },
    legal_dates_i18n: {
      en: [
        'Pilot from 1 Jul 2026 [OFF]',
        'Mandatory 1 Jan 2027 for revenue of AED 50m or more [OFF]',
        'Mandatory 1 Jul 2027 for revenue under AED 50m [OFF]',
        'Mandatory 1 Oct 2027 for government entities [OFF]',
        'ASP accreditation rule: MD 64/2025 [OFF] versus MD 168/2026 [CONFLICT]',
      ],
      ar: [
        'مرحلة تجريبية من 1 يوليو 2026 [OFF]',
        'إلزامي من 1 يناير 2027 لمن تبلغ إيراداته 50 مليون درهم أو أكثر [OFF]',
        'إلزامي من 1 يوليو 2027 لمن تقل إيراداته عن 50 مليون درهم [OFF]',
        'إلزامي من 1 أكتوبر 2027 للجهات الحكومية [OFF]',
        'قاعدة اعتماد مزوّدي الخدمة: القرار الوزاري 64/2025 [OFF] مقابل القرار الوزاري 168/2026 [CONFLICT]',
      ],
    },
    notes_i18n: {
      en: [
        'There is no direct taxpayer-to-FTA API: invoices go to an ASP, which sends over Peppol and reports the tax data to the FTA. [OFF]',
        'B2C and consumer receipts are out of scope; only invoiced B2B / B2G sales matter for a restaurant. [OFF]',
        'Format PINT-AE (UBL 2.1), no QR, no signature specified. The PINT-AE data dictionary and ASP APIs were not read.',
      ],
      ar: [
        'لا يوجد ربط مباشر بين المكلّف والهيئة الاتحادية للضرائب: تذهب الفواتير إلى مزوّد الخدمة، فيرسلها عبر Peppol ويبلّغ الهيئة بالبيانات الضريبية. [OFF]',
        'فواتير الأفراد وإيصالات المستهلكين خارج النطاق؛ ويهم المطعم فقط ما يُفوتر للشركات والجهات الحكومية. [OFF]',
        'الصيغة PINT-AE (UBL 2.1)، بلا رمز QR وبلا توقيع محدد. لم يُطّلع على قاموس بيانات PINT-AE ولا على واجهات مزوّدي الخدمة.',
      ],
    },
  },
  CN: {
    required_from_restaurant_i18n: {
      en: [
        'A tax-bureau account with real-name authentication',
        'A contract with a Leqi-connected invoice service provider (or Leqi qualification of its own, which has high thresholds)',
        'Tax classification codes for the menu items',
      ],
      ar: [
        'حساب لدى مكتب الضرائب موثّق بالاسم الحقيقي',
        'عقد مع مزوّد خدمة فواتير مرتبط بمنصة Leqi (أو تأهيل خاص لدى Leqi، وشروطه مرتفعة)',
        'رموز التصنيف الضريبي لأصناف المينو',
      ],
    },
    legal_dates_i18n: {
      en: [
        'Fully digitalised e-invoice nationwide from 1 Dec 2024 (STA Announcement 2024 No. 11) [OFF]',
        'Remaining paper stock to be verified or cancelled by 31 Dec 2026 [SEC]',
        'Shanghai Leqi shared-use trial guideline of 28 Jan 2026 [OFF]',
      ],
      ar: [
        'الفاتورة الإلكترونية الرقمية بالكامل على مستوى الدولة منذ 1 ديسمبر 2024 (إعلان إدارة الضرائب 2024 رقم 11) [OFF]',
        'يجب التحقق من المخزون الورقي المتبقي أو إلغاؤه حتى 31 ديسمبر 2026 [SEC]',
        'إرشادات التجربة المشتركة لمنصة Leqi في شنغهاي بتاريخ 28 يناير 2026 [OFF]',
      ],
    },
    notes_i18n: {
      en: [
        'The invoice is a record issued by the tax platform (20-digit number); the restaurant cannot generate or sign it itself.',
        'Leqi API, crypto and message formats are not public; they are given to approved participants only.',
        'A restaurant must issue an invoice on request, usually by a scan-to-issue QR on the receipt. [SEC]',
        'Only worthwhile with a Chinese restaurant customer.',
      ],
      ar: [
        'الفاتورة سجلّ تصدره المنصة الضريبية (رقم من 20 خانة)؛ ولا يستطيع المطعم إنشاءها أو توقيعها بنفسه.',
        'واجهات Leqi وتشفيرها وصيغ رسائلها غير منشورة؛ وتُعطى للمشاركين المعتمدين فقط.',
        'على المطعم إصدار فاتورة عند الطلب، وعادةً عبر رمز QR على الإيصال يمسحه الزبون لإصدارها. [SEC]',
        'لا يستحق الأمر إلا مع عميل مطعم في الصين.',
      ],
    },
  },
  DE: {
    required_from_restaurant_i18n: {
      en: [
        'A certified technical security system (TSE, BSI-certified) in or behind the cash register',
        'Register the cash register and the TSE with the tax office (Meldepflicht)',
        'For B2B e-invoices: an e-mail or Peppol address that can receive XRechnung / ZUGFeRD',
      ],
      ar: [
        'نظام أمان تقني معتمد (TSE، بشهادة BSI) داخل جهاز الكاشير أو خلفه',
        'تسجيل جهاز الكاشير ونظام TSE لدى مكتب الضرائب (واجب الإبلاغ)',
        'لفواتير الشركات الإلكترونية: بريد إلكتروني أو عنوان Peppol يستقبل XRechnung أو ZUGFeRD',
      ],
    },
    legal_dates_i18n: {
      en: [
        'Receiving e-invoices (EN 16931) mandatory for all businesses since 1 Jan 2025 [SEC]',
        'Issuing e-invoices mandatory 1 Jan 2027 (turnover over 800k EUR) and 1 Jan 2028 (all) [SEC]',
        'Till receipts with TSE (par. 146a AO) in force since 2020 [SEC]',
      ],
      ar: [
        'استقبال الفواتير الإلكترونية (EN 16931) إلزامي لجميع المنشآت منذ 1 يناير 2025 [SEC]',
        'إصدار الفواتير الإلكترونية إلزامي من 1 يناير 2027 (لمن يتجاوز رقم أعماله 800 ألف يورو) ومن 1 يناير 2028 (للجميع) [SEC]',
        'إيصالات الكاشير مع TSE (المادة 146a من قانون الضرائب) سارية منذ 2020 [SEC]',
      ],
    },
    notes_i18n: {
      en: [
        'No state API: post-audit model. Official government sites were not reachable during research, so dates are [SEC].',
        'Restaurant B2C receipts need the TSE signature and the DSFinV-K export, not an e-invoice. [SEC]',
        'Open question: whether restaurant bills above 250 EUR to businesses need XRechnung. [MEM]',
      ],
      ar: [
        'لا توجد واجهة حكومية: النموذج قائم على التدقيق اللاحق. لم تكن المواقع الحكومية الرسمية متاحة وقت البحث، لذلك التواريخ [SEC].',
        'إيصالات المطعم للأفراد تحتاج توقيع TSE وتصدير DSFinV-K، لا فاتورة إلكترونية. [SEC]',
        'سؤال مفتوح: هل تحتاج فواتير المطعم التي تتجاوز 250 يورو للشركات إلى XRechnung؟ [MEM]',
      ],
    },
  },
  EG: {
    required_from_restaurant_i18n: {
      en: [
        'ETA taxpayer profile with the ERP / POS system registered (client id and secret)',
        'An eSeal certificate on a USB token or HSM, reached through the signer service (PEM key or external signer URL)',
        'For e-receipts: POS registration at ETA (POS serial and pre-shared key)',
      ],
      ar: [
        'ملف ممول لدى مصلحة الضرائب المصرية مع تسجيل نظام ERP / نقطة البيع (معرّف العميل والرمز السري)',
        'شهادة ختم إلكتروني على مفتاح USB أو جهاز HSM، يُوصل إليها عبر خدمة التوقيع (مفتاح PEM أو رابط موقّع خارجي)',
        'للإيصالات الإلكترونية: تسجيل نقطة البيع لدى المصلحة (الرقم التسلسلي للجهاز والمفتاح المشترك)',
      ],
    },
    legal_dates_i18n: {
      en: [
        'E-invoice mandatory for VAT-registered taxpayers in ETA phases (rolling ETA resolutions, e.g. 281/2025, 361/2025) [OFF]',
        'Whether restaurants are on the e-receipt list is unverified [CONFLICT]',
      ],
      ar: [
        'الفاتورة الإلكترونية إلزامية للمسجلين في ضريبة القيمة المضافة على مراحل تحددها المصلحة (قرارات متتالية، مثل 281/2025 و361/2025) [OFF]',
        'لم يُتحقق بعد من إدراج المطاعم في قائمة الإيصال الإلكتروني [CONFLICT]',
      ],
    },
    notes_i18n: {
      en: [
        'Implemented. Documents v1.0 and receipts v1.2, CAdES-BES via the SignerProvider, see NOTES.md.',
      ],
      ar: [
        'منفّذ. المستندات بالإصدار 1.0 والإيصالات بالإصدار 1.2، والتوقيع CAdES-BES عبر SignerProvider، انظر NOTES.md.',
      ],
    },
  },
  ES: {
    required_from_restaurant_i18n: {
      en: [
        'A qualified electronic certificate (own, representative or company seal) valid for AEAT',
        'The software producer declaration (declaracion responsable) is the producer duty, not the restaurant',
      ],
      ar: [
        'شهادة إلكترونية مؤهلة (شخصية أو لممثل أو ختم شركة) صالحة لدى وكالة الضرائب AEAT',
        'إقرار منتج البرنامج (declaración responsable) واجب على الشركة المنتجة للبرنامج، لا على المطعم',
      ],
    },
    legal_dates_i18n: {
      en: [
        'VERI*FACTU legally 1 Jan 2027 (corporate income tax payers) and 1 Jul 2027 (others) [SEC]',
        'Ministry note of 5 Oct 2026 announces postponement to Oct 2028, NOT yet in the BOE in the sources read [CONFLICT]',
        'B2B e-invoice 6 Oct 2027 (turnover over 8M EUR) and 6 Oct 2028 (others) [SEC]',
      ],
      ar: [
        'نظام VERI*FACTU قانونياً من 1 يناير 2027 (لدافعي ضريبة الشركات) ومن 1 يوليو 2027 (للباقين) [SEC]',
        'بيان الوزارة بتاريخ 5 أكتوبر 2026 يعلن التأجيل إلى أكتوبر 2028، ولم يُنشر بعد في الجريدة الرسمية BOE في المصادر المطّلع عليها [CONFLICT]',
        'فاتورة الشركات الإلكترونية من 6 أكتوبر 2027 (لمن يتجاوز رقم أعماله 8 ملايين يورو) ومن 6 أكتوبر 2028 (للباقين) [SEC]',
      ],
    },
    notes_i18n: {
      en: [
        'The AEAT web-service description PDF was read [OFF]; endpoints: prewww1.aeat.es (test) and www1.agenciatributaria.gob.es (production), SOAP, client certificate.',
        'SHA-256 record chain and a QR (ValidarQR) are required; production URLs and QR details must be re-checked against the AEAT specs.',
        'Delegating certificate use in a SaaS (one certificate per customer) is an open design question.',
      ],
      ar: [
        'تمت قراءة ملف وصف خدمة AEAT [OFF]؛ والعناوين: prewww1.aeat.es (تجريبي) وwww1.agenciatributaria.gob.es (فعلي)، بروتوكول SOAP وشهادة عميل.',
        'مطلوب تسلسل سجلات SHA-256 ورمز QR (ValidarQR)؛ ويجب إعادة التحقق من العناوين الفعلية وتفاصيل QR وفق مواصفات AEAT.',
        'تفويض استخدام الشهادة ضمن نظام سحابي (شهادة لكل عميل) سؤال تصميم مفتوح.',
      ],
    },
  },
  FR: {
    required_from_restaurant_i18n: {
      en: [
        'A contract with an accredited platform (plateforme agreee, PA / PDP); the public portal (PPF) is only the directory',
        'Till compliance: NF525 certificate or editor attestation for the cash register software',
        'The SIREN / SIRET of every establishment',
      ],
      ar: [
        'عقد مع منصة معتمدة (plateforme agréée، PA / PDP)؛ والبوابة العامة (PPF) مجرد دليل',
        'مطابقة الكاشير: شهادة NF525 أو إقرار من مطوّر برنامج الكاشير',
        'رقم SIREN / SIRET لكل منشأة',
      ],
    },
    legal_dates_i18n: {
      en: [
        'Receiving e-invoices: all companies from 1 Sep 2026 [SEC]',
        'Issuing: large and mid-size companies from 1 Sep 2026; SMEs and micro from 1 Sep 2027 [SEC]',
        'E-reporting of B2C sales (data flows 10.3 / 10.4) follows the same calendar [SEC]',
        'External specifications v3.2 on the DGFiP page [OFF]',
      ],
      ar: [
        'استقبال الفواتير الإلكترونية: لجميع الشركات من 1 سبتمبر 2026 [SEC]',
        'الإصدار: للشركات الكبيرة والمتوسطة من 1 سبتمبر 2026؛ وللصغيرة والمتناهية الصغر من 1 سبتمبر 2027 [SEC]',
        'التبليغ الإلكتروني عن مبيعات الأفراد (تدفقات البيانات 10.3 / 10.4) يتبع الجدول نفسه [SEC]',
        'المواصفات الخارجية الإصدار 3.2 على صفحة DGFiP [OFF]',
      ],
    },
    notes_i18n: {
      en: [
        'Decentralised model: the taxpayer never sends to the state, a PA does. [OFF]',
        'The restaurant e-reporting data model and the AFNOR version differ between sources. [CONFLICT]',
      ],
      ar: [
        'نموذج لامركزي: المكلّف لا يرسل إلى الدولة أبداً، بل ترسل المنصة المعتمدة. [OFF]',
        'نموذج بيانات التبليغ الإلكتروني للمطاعم وإصدار AFNOR يختلفان بين المصادر. [CONFLICT]',
      ],
    },
  },
  IT: {
    required_from_restaurant_i18n: {
      en: [
        'Either an SDI accreditation of its own (long lead time) or a contract with an accredited intermediary',
        'A certified fiscal printer / Registratore Telematico (RT) for the daily corrispettivi (restaurant receipts)',
        'The SDI recipient code (codice destinatario) or a PEC address for receiving invoices',
      ],
      ar: [
        'إما اعتماد خاص لدى نظام SDI (يستغرق وقتاً طويلاً) أو عقد مع وسيط معتمد',
        'طابعة مالية معتمدة / جهاز Registratore Telematico (RT) لإيرادات اليوم (إيصالات المطعم)',
        'رمز المستلم في SDI (codice destinatario) أو عنوان PEC لاستقبال الفواتير',
      ],
    },
    legal_dates_i18n: {
      en: [
        'B2B and B2C e-invoicing through SDI mandatory since 1 Jan 2019 [SEC]',
        'FatturaPA FPR12, technical specs 1.9 / 1.9.1 [SEC] (Allegato A v1.9 read on a mirror)',
        'Corrispettivi: daily telematic transmission by RT [SEC]',
      ],
      ar: [
        'الفوترة الإلكترونية للشركات والأفراد عبر SDI إلزامية منذ 1 يناير 2019 [SEC]',
        'FatturaPA بصيغة FPR12، المواصفات التقنية 1.9 / 1.9.1 [SEC] (قُرئ الملحق A الإصدار 1.9 من نسخة بديلة)',
        'الإيرادات اليومية: إرسال إلكتروني يومي عبر جهاز RT [SEC]',
      ],
    },
    notes_i18n: {
      en: [
        'Restaurant B2C normally issues a documento commerciale through the RT, and a FatturaPA invoice only on request.',
        'Official Agenzia Entrate HTML pages were not reachable during research; specs 1.9.1 content was not read.',
      ],
      ar: [
        'يصدر المطعم للأفراد عادةً مستنداً تجارياً عبر جهاز RT، ولا يصدر فاتورة FatturaPA إلا عند الطلب.',
        'لم تكن صفحات وكالة الإيرادات الرسمية متاحة وقت البحث؛ ولم يُطّلع على محتوى المواصفات 1.9.1.',
      ],
    },
  },
  JO: {
    required_from_restaurant_i18n: {
      en: [
        'JoFotara portal account with client id and secret key (generated in the portal)',
        'Income and sales tax department activity number',
      ],
      ar: [
        'حساب على بوابة جو فوترة مع معرّف العميل والمفتاح السري (يُنشآن من البوابة)',
        'رقم النشاط لدى دائرة ضريبة الدخل والمبيعات',
      ],
    },
    legal_dates_i18n: {
      en: [
        'JoFotara national e-invoicing system, phased by taxpayer category [MEM]',
      ],
      ar: [
        'نظام جو فوترة الوطني للفوترة الإلكترونية، على مراحل حسب فئة المكلّف [MEM]',
      ],
    },
    notes_i18n: {
      en: [
        'Implemented. Clearance model, UBL 2.1 XML, QR returned by the authority.',
      ],
      ar: [
        'منفّذ. نموذج الاعتماد المسبق، XML بصيغة UBL 2.1، ورمز QR تعيده الدائرة.',
      ],
    },
  },
  PT: {
    required_from_restaurant_i18n: {
      en: [
        'Invoicing software certified by AT (Autoridade Tributaria), or a certified provider',
        'Document series registered at AT, which returns the validation code used in the ATCUD',
        'AT web-service sub-user (WFA/WSE) with invoicing permission, when documents are sent in real time',
      ],
      ar: [
        'برنامج فوترة معتمد من هيئة الضرائب AT، أو مزوّد معتمد',
        'سلاسل مستندات مسجلة لدى الهيئة، تعيد رمز التحقق المستخدم في ATCUD',
        'مستخدم فرعي لخدمة الهيئة (WFA/WSE) بصلاحية الفوترة، عند إرسال المستندات لحظياً',
      ],
    },
    legal_dates_i18n: {
      en: [
        'ATCUD + QR on all fiscal documents since 1 Jan 2023 [SEC]',
        'Portaria 195/2020 defines the QR content [OFF]',
        'B2G CIUS-PT e-invoice for all suppliers in 2026 [SEC]',
        'Qualified e-signature claim for 2027 not verified [MEM]',
      ],
      ar: [
        'ATCUD ورمز QR على جميع المستندات الضريبية منذ 1 يناير 2023 [SEC]',
        'القرار Portaria 195/2020 يحدد محتوى رمز QR [OFF]',
        'فاتورة الجهات الحكومية الإلكترونية CIUS-PT لجميع الموردين في 2026 [SEC]',
        'لم يُتحقق من اشتراط التوقيع الإلكتروني المؤهل في 2027 [MEM]',
      ],
    },
    notes_i18n: {
      en: [
        'AT certification of the software is mandatory and takes time (about 30 days after a finished product [SEC]); a certified provider may be cheaper than certifying ourselves.',
        'AT web-service endpoints, authentication and the RSA hash chain are from memory [MEM].',
      ],
      ar: [
        'اعتماد البرنامج من الهيئة إلزامي ويستغرق وقتاً (نحو 30 يوماً بعد اكتمال المنتج [SEC])؛ وقد يكون المزوّد المعتمد أرخص من اعتماد برنامجنا بأنفسنا.',
        'عناوين خدمة الهيئة وطريقة المصادقة وتسلسل بصمة RSA مأخوذة من الذاكرة [MEM].',
      ],
    },
  },
  SA: {
    required_from_restaurant_i18n: {
      en: [
        'Fatoora portal OTP per device (EGS unit), then compliance tests and a production CSID',
        'VAT registration number and commercial registration',
      ],
      ar: [
        'رمز OTP من بوابة فاتورة لكل جهاز (وحدة EGS)، ثم اختبارات المطابقة وشهادة CSID للإنتاج',
        'رقم التسجيل في ضريبة القيمة المضافة والسجل التجاري',
      ],
    },
    legal_dates_i18n: {
      en: [
        'Phase 1 (generation) since 4 Dec 2021 [OFF]',
        'Phase 2 (integration) in waves; wave 24 30 Jun 2026, wave 25 1 Feb 2027 [SEC]',
      ],
      ar: [
        'المرحلة الأولى (الإصدار) منذ 4 ديسمبر 2021 [OFF]',
        'المرحلة الثانية (الربط والتكامل) على موجات؛ الموجة 24 في 30 يونيو 2026، والموجة 25 في 1 فبراير 2027 [SEC]',
      ],
    },
    notes_i18n: {
      en: [
        'Implemented. Clearance (B2B) and reporting (B2C), XAdES-B-B signature, ICV/PIH chain, TLV QR.',
      ],
      ar: [
        'منفّذ. اعتماد مسبق (للشركات) وتبليغ (للأفراد)، توقيع XAdES-B-B، تسلسل ICV/PIH، ورمز QR بصيغة TLV.',
      ],
    },
  },
  TR: {
    required_from_restaurant_i18n: {
      en: [
        'A Mali Muhur (qualified seal) from Kamu SM, or the integrator signs on its side',
        'A contract with a private integrator (ozel entegrator) approved by GIB',
        'For fiscal receipts: a type-approved new-generation cash register (YN OKC) with the manufacturer integration',
      ],
      ar: [
        'ختم مالي مؤهل (Mali Mühür) من Kamu SM، أو يوقّع المزوّد من جهته',
        'عقد مع مزوّد تكامل خاص (özel entegratör) معتمد من إدارة الإيرادات GİB',
        'للإيصالات المالية: جهاز كاشير من الجيل الجديد معتمد النوع (YN ÖKC) مع ربط الشركة المصنّعة',
      ],
    },
    legal_dates_i18n: {
      en: [
        'e-Arsiv for all invoices from 1 Jan 2027 [SEC]',
        'UBL-TR code-list package updated, live from 14 Sep 2026 [SEC]',
        'e-Fatura for taxpayers above the turnover threshold (3m TRY) or in listed sectors [SEC]',
      ],
      ar: [
        'e-Arşiv لجميع الفواتير من 1 يناير 2027 [SEC]',
        'تحديث حزمة قوائم رموز UBL-TR، سارية من 14 سبتمبر 2026 [SEC]',
        'e-Fatura للمكلّفين فوق حد رقم الأعمال (3 ملايين ليرة) أو في القطاعات المحددة [SEC]',
      ],
    },
    notes_i18n: {
      en: [
        'Weakest evidence of all countries: gib.gov.tr was not reachable, so everything here is [SEC].',
        'UBL-TR 1.2.1 in an SBDH ZIP, XAdES-BES signature; there is no standard integrator API.',
        'The OKC fiscal receipt needs approved hardware and a manufacturer-specific GMP-3 integration, a separate project.',
      ],
      ar: [
        'أضعف الأدلة بين كل الدول: موقع gib.gov.tr لم يكن متاحاً، لذلك كل ما هنا [SEC].',
        'UBL-TR 1.2.1 داخل ملف ZIP بصيغة SBDH، وتوقيع XAdES-BES؛ ولا توجد واجهة موحّدة لمزوّدي التكامل.',
        'إيصال ÖKC المالي يحتاج جهازاً معتمداً وربطاً خاصاً بالشركة المصنّعة (GMP-3)، وهو مشروع منفصل.',
      ],
    },
  },
};
