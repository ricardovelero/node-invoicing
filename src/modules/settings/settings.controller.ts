import type { RequestHandler } from "express";
import * as authService from "../auth/auth.service";
import {
  changePasswordSchema,
  type ChangePasswordErrors,
  createLocalizationSettingsValues,
  createOrganizationSettingsValues,
  createProfileSettingsValues,
  createSecuritySettingsValues,
  type OrganizationSettingsErrors,
  type OrganizationSettingsValues,
  type ProfileSettingsErrors,
  type ProfileSettingsValues,
  type SecuritySettingsErrors,
  localizationSettingsSchema,
  organizationFiscalRegimes,
  organizationSettingsSchema,
  profileSettingsSchema,
  securitySettingsSchema,
  switchOrganizationSchema,
  type VerifactuCertificateErrors,
  verifactuCertificateSchema,
} from "./settings.schema";
import { VerifactuCertificateError } from "../verifactu/verifactu-certificate";
import { usesVerifactu } from "../verifactu/verifactu-regime";
import { supportedOrganizationCountryCodes } from "../../lib/countries";
import { createCurrencyOptions } from "../../lib/currencies";
import { defaultLocale, supportedLocales } from "../../lib/i18n";
import { daysToMs } from "../../lib/session-policy";
import { createTimeZoneOptions } from "../../lib/time-zones";
import {
  customRateType,
  getWithholdingRateOptions,
  isSpanishIrpfEligible,
  legalForms,
} from "../../lib/withholding";
import {
  getActiveSessionsForUser,
  getProfileForUser,
  getVerifactuCertificateForOrganization,
  removeVerifactuCertificateForOrganization,
  saveVerifactuCertificateForOrganization,
  getOrganizationsForUser,
  createOrganizationForUser,
  revokeOtherSessionsForUser,
  revokeSessionForUser,
  switchOrganizationForUser,
  updateProfileForUser,
  updateLocalizationSettings,
  updateOrganizationSettings,
  updateSecuritySettings,
  type ActiveSession,
  type OrganizationMembershipView,
} from "./settings.service";

type Request = Parameters<RequestHandler>[0];
type Response = Parameters<RequestHandler>[1];
type SelectOption = { value: string; label: string };

const countryLabels: Record<
  (typeof supportedOrganizationCountryCodes)[number],
  string
> = {
  ES: "Spain",
  GB: "United Kingdom",
  US: "United States of America",
};

const legalFormTranslationKeys: Record<(typeof legalForms)[number], string> = {
  sole_trader: "settings.legalForms.soleTrader",
  company: "settings.legalForms.company",
};

const fiscalRegimeTranslationKeys: Record<(typeof organizationFiscalRegimes)[number], string> = {
  VERIFACTU: "settings.fiscalRegimes.verifactu",
  SII: "settings.fiscalRegimes.sii",
  FORAL: "settings.fiscalRegimes.foral",
};

const getFiscalRegimeOptions = (req: Request): SelectOption[] =>
  organizationFiscalRegimes.map((fiscalRegime) => ({
    value: fiscalRegime,
    label: req.t(fiscalRegimeTranslationKeys[fiscalRegime]),
  }));

const valuesAreIrpfEligible = (values: ReturnType<typeof createOrganizationSettingsValues>) =>
  isSpanishIrpfEligible({
    countryCode: values.countryCode,
    legalForm: values.legalForm,
  });

const getCountryOptions = (_req: Request): SelectOption[] =>
  supportedOrganizationCountryCodes.map((countryCode) => ({
    value: countryCode,
    label: countryLabels[countryCode],
  }));

const getLegalFormOptions = (req: Request): SelectOption[] =>
  legalForms.map((legalForm) => ({
    value: legalForm,
    label: req.t(legalFormTranslationKeys[legalForm]),
  }));

const getWithholdingRateTypeOptions = (
  countryCode: string,
  req: Request,
): SelectOption[] => [
  ...getWithholdingRateOptions(countryCode),
  { value: customRateType, label: req.t("settings.withholding.customRate") },
];

const createOrganizationSettingsViewModel = (
  req: Request,
  values: OrganizationSettingsValues,
  errors: OrganizationSettingsErrors = {},
  options: {
    mode?: "create" | "edit";
    title?: string;
    heading?: string;
    description?: string;
    activeSettingsPage?: string;
    formAction?: string;
    submitLabel?: string;
    cancelHref?: string;
  } = {},
) => ({
  title: options.title ?? req.t("settings.sections.organization.title"),
  heading: options.heading ?? req.t("settings.sections.organization.title"),
  description:
    options.description ??
    req.t("settings.sections.organization.description", {
      name: req.auth!.organization.name,
    }),
  activeSettingsPage: options.activeSettingsPage ?? "organization",
  formAction: options.formAction ?? "/settings/organization",
  submitLabel: options.submitLabel ?? req.t("settings.actions.save"),
  cancelHref: options.cancelHref ?? "/settings",
  mode: options.mode ?? "edit",
  values,
  withholdingEligible: valuesAreIrpfEligible(values),
  withholdingRateOptions: getWithholdingRateOptions(values.countryCode),
  withholdingRateTypeOptions: getWithholdingRateTypeOptions(
    values.countryCode,
    req,
  ),
  countryOptions: getCountryOptions(req),
  currencyOptions: createCurrencyOptions(),
  legalFormOptions: getLegalFormOptions(req),
  fiscalRegimeOptions: getFiscalRegimeOptions(req),
  errors,
});

const getAuditContext = (req: Request) => ({
  ip: req.ip ?? null,
  userAgent: req.get("user-agent") ?? null,
  sessionId: req.sessionID ?? null,
});

const assignActiveOrganizationSession = (
  req: Request,
  organization: {
    organizationId: string;
    sessionIdleTimeoutMinutes: number;
    sessionAbsoluteLifetimeDays: number;
  },
) => {
  req.session.organizationId = organization.organizationId;
  req.session.sessionIdleTimeoutMinutes = organization.sessionIdleTimeoutMinutes;
  req.session.sessionAbsoluteLifetimeDays =
    organization.sessionAbsoluteLifetimeDays;
  req.session.cookie.maxAge = daysToMs(
    organization.sessionAbsoluteLifetimeDays,
  );
};

// Resolve like a browser would (`\` acts as `/`, tabs are dropped) and only keep same-origin paths.
const getSafeReturnPath = (path: string | undefined) => {
  const base = new URL("http://localhost");

  if (!path?.startsWith("/")) {
    return "/";
  }

  try {
    const resolved = new URL(path, base);
    // Dot segments can normalize to `//host`, which a browser treats as protocol-relative.
    return resolved.origin === base.origin && !resolved.pathname.startsWith("//")
      ? `${resolved.pathname}${resolved.search}${resolved.hash}`
      : "/";
  } catch {
    return "/";
  }
};

const createOrganizationMembershipViews = (
  memberships: OrganizationMembershipView[],
  currentOrganizationId: string,
) =>
  memberships.map((membership) => ({
    ...membership,
    isCurrent: membership.organizationId === currentOrganizationId,
  }));

const createOrganizationsViewModel = async (req: Request) => {
  const memberships = await getOrganizationsForUser(req.auth!.user.id);

  return {
    title: req.t("settings.sections.organizations.title"),
    activeSettingsPage: "organizations",
    currentOrganization: req.auth!.organization,
    memberships: createOrganizationMembershipViews(
      memberships,
      req.auth!.organization.id,
    ),
  };
};

const createProfileSettingsViewModel = (
  req: Request,
  values: ProfileSettingsValues,
  errors: ProfileSettingsErrors = {},
) => ({
  title: req.t("settings.sections.profile.title"),
  activeSettingsPage: "profile",
  values,
  errors,
  timeZoneOptions: createTimeZoneOptions(
    req.t("settings.profile.applicationDefaultTimeZone"),
  ),
});

type SecuritySessionView = ActiveSession & {
  createdAtDisplay: string;
  createdAtIso: string;
  expiresAtDisplay: string;
  expiresAtIso: string;
  lastSeenAtDisplay: string;
  lastSeenAtIso: string;
};

const formatDateTime = (date: Date, locale: string = defaultLocale) =>
  new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);

const createSecuritySessionViews = (
  sessions: ActiveSession[],
  locale: string,
): SecuritySessionView[] =>
  sessions.map((session) => ({
    ...session,
    createdAtDisplay: formatDateTime(session.createdAt, locale),
    createdAtIso: session.createdAt.toISOString(),
    expiresAtDisplay: formatDateTime(session.expiresAt, locale),
    expiresAtIso: session.expiresAt.toISOString(),
    lastSeenAtDisplay: formatDateTime(session.lastSeenAt, locale),
    lastSeenAtIso: session.lastSeenAt.toISOString(),
  }));

const renderSecuritySettingsForm = async (
  req: Request,
  res: Response,
  {
    status = 200,
    values = createSecuritySettingsValues(req.auth!.organization),
    timeoutErrors = {},
    passwordErrors = {},
  }: {
    status?: number;
    values?: ReturnType<typeof createSecuritySettingsValues>;
    timeoutErrors?: SecuritySettingsErrors;
    passwordErrors?: ChangePasswordErrors;
  } = {},
) => {
  const activeSessions = await getActiveSessionsForUser(
    req.auth!.user.id,
    req.sessionID,
  );

  return res.status(status).render("pages/settings/security.njk", {
    title: req.t("settings.sections.security.title"),
    activeSettingsPage: "security",
    values,
    errors: timeoutErrors,
    passwordErrors,
    sessions: createSecuritySessionViews(
      activeSessions,
      req.auth!.organization.locale,
    ),
  });
};

export const renderSettingsOverview: RequestHandler = (req, res) => {
  res.render("pages/settings/index.njk", {
    title: req.t("settings.title"),
    activeSettingsPage: "overview",
  });
};

export const redirectGeneralSettings: RequestHandler = (_req, res) => {
  res.redirect("/settings/profile");
};

export const renderProfileSettings: RequestHandler = async (req, res, next) => {
  try {
    const profile = await getProfileForUser(req.auth!.user.id);

    if (!profile) {
      return res.status(404).render("pages/errors/not-found.njk", {
        title: req.t("settings.profile.notFound"),
        path: req.path,
      });
    }

    return res.render(
      "pages/settings/profile.njk",
      createProfileSettingsViewModel(
        req,
        createProfileSettingsValues(profile),
      ),
    );
  } catch (error) {
    return next(error);
  }
};

export const updateProfileSettingsController: RequestHandler = async (
  req,
  res,
  next,
) => {
  const result = profileSettingsSchema.safeParse(req.body);

  if (!result.success) {
    return res.status(422).render(
      "pages/settings/profile.njk",
      createProfileSettingsViewModel(
        req,
        createProfileSettingsValues({
          ...req.body,
          email: req.auth!.user.email,
        }),
        result.error.flatten().fieldErrors,
      ),
    );
  }

  try {
    await updateProfileForUser(req.auth!.user.id, result.data);
    req.flash("success", req.t("settings.flash.profileUpdated"));
    return res.redirect("/settings/profile");
  } catch (error) {
    return next(error);
  }
};

export const renderOrganizationSettings: RequestHandler = (req, res) => {
  const values = createOrganizationSettingsValues(req.auth!.organization);

  res.render(
    "pages/settings/organization.njk",
    createOrganizationSettingsViewModel(req, values),
  );
};

export const renderNewOrganizationSettings: RequestHandler = (req, res) => {
  res.render(
    "pages/settings/organization-new.njk",
    createOrganizationSettingsViewModel(
      req,
      createOrganizationSettingsValues({
        countryCode: req.auth!.organization.countryCode,
        currency: req.auth!.organization.currency,
      }),
      {},
      {
        mode: "create",
        title: req.t("settings.organizations.newTitle"),
        heading: req.t("settings.organizations.newTitle"),
        description: req.t("settings.organizations.newDescription"),
        activeSettingsPage: "organizations",
        formAction: "/settings/organizations",
        submitLabel: req.t("settings.actions.createOrganization"),
        cancelHref: "/settings/organizations",
      },
    ),
  );
};

export const updateOrganizationSettingsController: RequestHandler = async (req, res) => {
  const result = organizationSettingsSchema.safeParse(req.body);

  if (!result.success) {
    const values = createOrganizationSettingsValues(req.body);

    return res.status(422).render(
      "pages/settings/organization.njk",
      createOrganizationSettingsViewModel(
        req,
        values,
        result.error.flatten().fieldErrors,
      ),
    );
  }

  await updateOrganizationSettings(req.auth!.organization.id, result.data);
  req.flash("success", req.t("settings.flash.updated"));
  res.redirect("/settings/organization");
};

export const renderLocalizationSettings: RequestHandler = (req, res) => {
  res.render("pages/settings/localization.njk", {
    title: req.t("settings.sections.localization.title"),
    activeSettingsPage: "localization",
    values: createLocalizationSettingsValues(req.auth!.organization),
    localeOptions: supportedLocales,
    errors: {},
  });
};

export const updateLocalizationSettingsController: RequestHandler = async (req, res) => {
  const result = localizationSettingsSchema.safeParse(req.body);

  if (!result.success) {
    return res.status(422).render("pages/settings/localization.njk", {
      title: req.t("settings.sections.localization.title"),
      activeSettingsPage: "localization",
      values: createLocalizationSettingsValues(req.body),
      localeOptions: supportedLocales,
      errors: result.error.flatten().fieldErrors,
    });
  }

  await updateLocalizationSettings(req.auth!.organization.id, result.data);
  req.flash("success", req.t("settings.flash.localizationUpdated"));
  res.redirect("/settings/localization");
};

export const renderSecuritySettings: RequestHandler = async (req, res) => {
  return renderSecuritySettingsForm(req, res);
};

export const updateSecuritySettingsController: RequestHandler = async (req, res) => {
  const result = securitySettingsSchema.safeParse(req.body);

  if (!result.success) {
    return renderSecuritySettingsForm(req, res, {
      status: 422,
      values: createSecuritySettingsValues(req.body),
      timeoutErrors: result.error.flatten().fieldErrors,
    });
  }

  await updateSecuritySettings(req.auth!.organization.id, result.data);
  req.flash("success", req.t("settings.flash.securityUpdated"));
  res.redirect("/settings/security");
};

export const redirectSecurityRateLimited: RequestHandler = (req, res) => {
  req.flash("error", req.t("auth.flash.rateLimited"));
  return res.redirect("/settings/security");
};

export const updatePasswordController: RequestHandler = async (req, res, next) => {
  const result = changePasswordSchema.safeParse(req.body);

  if (!result.success) {
    return renderSecuritySettingsForm(req, res, {
      status: 422,
      passwordErrors: result.error.flatten().fieldErrors,
    });
  }

  const passwordResult = await authService.changePassword({
    userId: req.auth!.user.id,
    currentPassword: result.data.currentPassword,
    newPassword: result.data.newPassword,
    currentSessionId: req.sessionID,
  });

  if (!passwordResult.ok && passwordResult.reason === "invalidCurrentPassword") {
    return renderSecuritySettingsForm(req, res, {
      status: 422,
      passwordErrors: {
        currentPassword: ["Current password is incorrect."],
      },
    });
  }

  if (!passwordResult.ok && passwordResult.reason === "userNotFound") {
    return renderSecuritySettingsForm(req, res, {
      status: 404,
      passwordErrors: {
        currentPassword: ["Unable to find your account."],
      },
    });
  }

  if (!passwordResult.ok) {
    return next(new Error("Unable to change password."));
  }

  await authService.recordAuthAuditEvent({
    type: "PASSWORD_CHANGED",
    userId: req.auth!.user.id,
    organizationId: req.auth!.organization.id,
    ...getAuditContext(req),
  });

  req.flash("success", req.t("settings.flash.passwordUpdated"));
  return res.redirect("/settings/security");
};

export const revokeSessionController: RequestHandler = async (req, res) => {
  const sessionId = Array.isArray(req.params.sessionId)
    ? req.params.sessionId[0]
    : req.params.sessionId;

  if (!sessionId) {
    req.flash("error", req.t("settings.flash.sessionNotRevoked"));
    return res.redirect("/settings/security");
  }

  const result = await revokeSessionForUser(
    req.auth!.user.id,
    sessionId,
    req.sessionID,
  );

  if (result.revoked) {
    await authService.recordAuthAuditEvent({
      type: "SESSION_REVOKED",
      userId: req.auth!.user.id,
      organizationId: req.auth!.organization.id,
      ...getAuditContext(req),
      metadata: {
        targetSessionId: sessionId,
      },
    });
    req.flash("success", req.t("settings.flash.sessionRevoked"));
  } else {
    req.flash("error", req.t("settings.flash.sessionNotRevoked"));
  }

  return res.redirect("/settings/security");
};

export const revokeOtherSessionsController: RequestHandler = async (req, res) => {
  const result = await revokeOtherSessionsForUser(
    req.auth!.user.id,
    req.sessionID,
  );

  await authService.recordAuthAuditEvent({
    type: "SESSION_REVOKED",
    userId: req.auth!.user.id,
    organizationId: req.auth!.organization.id,
    ...getAuditContext(req),
    metadata: {
      scope: "otherSessions",
      revokedCount: result.revokedCount,
    },
  });

  req.flash(
    "success",
    req.t("settings.flash.otherSessionsRevoked", {
      count: result.revokedCount,
    }),
  );
  return res.redirect("/settings/security");
};

export const renderOrganizationsSettings: RequestHandler = async (req, res) => {
  res.render(
    "pages/settings/organizations.njk",
    await createOrganizationsViewModel(req),
  );
};

export const createOrganizationController: RequestHandler = async (req, res, next) => {
  const result = organizationSettingsSchema.safeParse(req.body);

  if (!result.success) {
    return res.status(422).render(
      "pages/settings/organization-new.njk",
      createOrganizationSettingsViewModel(
        req,
        createOrganizationSettingsValues(req.body),
        result.error.flatten().fieldErrors,
        {
          mode: "create",
          title: req.t("settings.organizations.newTitle"),
          heading: req.t("settings.organizations.newTitle"),
          description: req.t("settings.organizations.newDescription"),
          activeSettingsPage: "organizations",
          formAction: "/settings/organizations",
          submitLabel: req.t("settings.actions.createOrganization"),
          cancelHref: "/settings/organizations",
        },
      ),
    );
  }

  try {
    await createOrganizationForUser(
      req.auth!.user.id,
      result.data,
    );

    req.flash("success", req.t("settings.flash.organizationCreated"));
    return res.redirect("/settings/organizations");
  } catch (error) {
    return next(error);
  }
};

export const switchOrganizationController: RequestHandler = async (req, res, next) => {
  const result = switchOrganizationSchema.safeParse(req.body);
  const returnPath = getSafeReturnPath(
    typeof req.body.returnTo === "string" ? req.body.returnTo : undefined,
  );

  if (!result.success) {
    req.flash("error", req.t("settings.flash.organizationNotSwitched"));
    return res.redirect(returnPath);
  }

  try {
    const organization = await switchOrganizationForUser(
      req.auth!.user.id,
      result.data.organizationId,
    );

    if (!organization.ok) {
      req.flash("error", req.t("settings.flash.organizationNotSwitched"));
      return res.redirect(returnPath);
    }

    assignActiveOrganizationSession(req, organization);
    req.flash("success", req.t("settings.flash.organizationSwitched"));
    return res.redirect(returnPath);
  } catch (error) {
    return next(error);
  }
};

const normalizeNif = (value: string) => value.trim().toUpperCase().replace(/^ES/u, "");

const createVerifactuSettingsViewModel = async (
  req: Request,
  errors: VerifactuCertificateErrors = {},
) => {
  const organization = req.auth!.organization;
  const certificate = await getVerifactuCertificateForOrganization(organization.id);
  const nifMismatch =
    certificate?.holderNif &&
    organization.taxId &&
    normalizeNif(certificate.holderNif) !== normalizeNif(organization.taxId);

  return {
    title: req.t("settings.sections.verifactu.title"),
    activeSettingsPage: "verifactu",
    usesVerifactu: usesVerifactu(organization),
    certificate,
    certificateExpired: !!certificate && certificate.validTo <= new Date(),
    certificateUnreadable: !!certificate && !certificate.readable,
    nifMismatchMessage: nifMismatch
      ? req.t("settings.verifactu.nifMismatch", {
          certificateNif: certificate.holderNif!,
          organizationNif: organization.taxId!,
        })
      : null,
    errors,
  };
};

export const renderVerifactuSettings: RequestHandler = async (req, res) => {
  res.render("pages/settings/verifactu.njk", await createVerifactuSettingsViewModel(req));
};

const renderVerifactuSettingsErrors = async (
  req: Request,
  res: Response,
  errors: VerifactuCertificateErrors,
) =>
  res.status(422).render(
    "pages/settings/verifactu.njk",
    await createVerifactuSettingsViewModel(req, errors),
  );

export const uploadVerifactuCertificateController: RequestHandler = async (req, res) => {
  const result = verifactuCertificateSchema.safeParse(req.body);

  if (!result.success) {
    const { fieldErrors } = result.error.flatten();

    return renderVerifactuSettingsErrors(req, res, {
      certificate: fieldErrors.certificate?.map((key) =>
        req.t(`settings.verifactu.errors.${key}`)),
      certificatePassword: fieldErrors.certificatePassword?.map((key) =>
        req.t(`settings.verifactu.errors.${key}`)),
    });
  }

  try {
    await saveVerifactuCertificateForOrganization(req.auth!.organization.id, {
      pfx: result.data.certificate.data,
      passphrase: result.data.certificatePassword,
    });
  } catch (error) {
    if (!(error instanceof VerifactuCertificateError)) {
      throw error;
    }

    const field = error.reason === "invalidPassword" ? "certificatePassword" : "certificate";

    return renderVerifactuSettingsErrors(req, res, {
      [field]: [req.t(`settings.verifactu.errors.${error.reason}`)],
    });
  }

  req.flash("success", req.t("settings.verifactu.uploaded"));
  res.redirect("/settings/verifactu");
};

export const removeVerifactuCertificateController: RequestHandler = async (req, res) => {
  await removeVerifactuCertificateForOrganization(req.auth!.organization.id);
  req.flash("success", req.t("settings.verifactu.removed"));
  res.redirect("/settings/verifactu");
};
