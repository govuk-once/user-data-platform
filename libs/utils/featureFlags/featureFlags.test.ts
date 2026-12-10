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

  describe('enableIdx deploy gate', () => {
    it.each([
      ['false', 'false'],
      ['empty', ''],
    ])(
      'returns false without calling AppConfig when IDX_ALLOWED is %s',
      async (_label, value) => {
        process.env.IDX_ALLOWED = value;
        mockGetAppConfig.mockResolvedValue({ enableIdx: { enabled: true } });
        const logger = { warn: vi.fn() };

        await expect(
          isFeatureEnabled('enableIdx', { logger: logger as never }),
        ).resolves.toBe(false);
        expect(mockGetAppConfig).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          'Feature flag is not allowed here, flag is off',
          { flag: 'enableIdx', gate: 'IDX_ALLOWED' },
        );
      },
    );

    it('returns false without calling AppConfig when IDX_ALLOWED is unset', async () => {
      delete process.env.IDX_ALLOWED;
      mockGetAppConfig.mockResolvedValue({ enableIdx: { enabled: true } });

      await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
      expect(mockGetAppConfig).not.toHaveBeenCalled();
    });

    it('does not gate other flags', async () => {
      delete process.env.IDX_ALLOWED;
      mockGetAppConfig.mockResolvedValue({
        enableNewIdentityFlow: { enabled: true },
      });

      await expect(isFeatureEnabled('enableNewIdentityFlow')).resolves.toBe(
        true,
      );
    });
  });

  describe('options', () => {
    it('passes a custom maxAge to AppConfig', async () => {
      mockGetAppConfig.mockResolvedValue({ enableIdx: { enabled: true } });

      await expect(isFeatureEnabled('enableIdx', { maxAge: 5 })).resolves.toBe(
        true,
      );
      expect(mockGetAppConfig).toHaveBeenCalledWith(
        'profile-id',
        expect.objectContaining({ maxAge: 5 }),
      );
    });

    it('returns false when AppConfig returns nothing', async () => {
      mockGetAppConfig.mockResolvedValue(undefined);

      await expect(isFeatureEnabled('enableIdx')).resolves.toBe(false);
    });

    it('logs a warning when AppConfig is not configured', async () => {
      delete process.env.APPCONFIG_PROFILE_ID;
      const logger = { warn: vi.fn() };

      await expect(
        isFeatureEnabled('enableIdx', { logger: logger as never }),
      ).resolves.toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        'AppConfig is not configured, feature flag is off',
        { flag: 'enableIdx' },
      );
    });

    it('logs a warning when AppConfig cannot be read', async () => {
      const error = new Error('AccessDenied');
      mockGetAppConfig.mockRejectedValue(error);
      const logger = { warn: vi.fn() };

      await expect(
        isFeatureEnabled('enableIdx', { logger: logger as never }),
      ).resolves.toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        'Failed to read feature flags, feature flag is off',
        { flag: 'enableIdx', error },
      );
    });
  });
});
