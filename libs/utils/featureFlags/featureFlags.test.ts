import { isFeatureEnabled } from './featureFlags';

const { mockGetAppConfig } = vi.hoisted(() => ({
  mockGetAppConfig: vi.fn(),
}));

vi.mock('@aws-lambda-powertools/parameters/appconfig', () => ({
  getAppConfig: mockGetAppConfig,
}));

describe('isFeatureEnabled', () => {
  const envKeys = [
    'APPCONFIG_APPLICATION_ID',
    'APPCONFIG_ENVIRONMENT_ID',
    'APPCONFIG_PROFILE_ID',
  ] as const;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env.APPCONFIG_APPLICATION_ID = 'app-id';
    process.env.APPCONFIG_ENVIRONMENT_ID = 'env-id';
    process.env.APPCONFIG_PROFILE_ID = 'profile-id';
    process.env.IDX_ALLOWED = 'true';
  });

  afterEach(() => {
    for (const key of envKeys) {
      delete process.env[key];
    }
    delete process.env.IDX_ALLOWED;
  });

  it('returns true when the flag is enabled', async () => {
    mockGetAppConfig.mockResolvedValue({ enableIdx: { enabled: true } });

    await expect(isFeatureEnabled('enableIdx')).resolves.toBe(true);
    expect(mockGetAppConfig).toHaveBeenCalledWith('profile-id', {
      application: 'app-id',
      environment: 'env-id',
      transform: 'json',
      maxAge: 60,
    });
  });

  it('returns false when the flag is disabled', async () => {
    mockGetAppConfig.mockResolvedValue({ enableIdx: { enabled: false } });

    await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
  });

  it('returns false when the flag is not defined', async () => {
    mockGetAppConfig.mockResolvedValue({
      enableNewIdentityFlow: { enabled: true },
    });

    await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
  });

  it.each(envKeys)(
    'returns false without calling AppConfig when %s is missing',
    async (key) => {
      delete process.env[key];

      await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
      expect(mockGetAppConfig).not.toHaveBeenCalled();
    },
  );

  it('returns false when AppConfig cannot be read', async () => {
    mockGetAppConfig.mockRejectedValue(new Error('AccessDenied'));

    await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
  });
});
