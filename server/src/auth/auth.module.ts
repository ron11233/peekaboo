import { DynamicModule, Logger, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/user.entity.js';
import { readAuthSettings } from './auth-settings.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { FakeGoogleVerifier } from './google/fake-google-verifier.js';
import { GoogleVerifier } from './google/google-verifier.js';
import { RealGoogleVerifier } from './google/real-google-verifier.js';
import { RefreshToken } from './refresh-token.entity.js';
import { TestModeController } from './test-mode.controller.js';

const ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60;

@Module({})
export class AuthModule {
  static register(): DynamicModule {
    const { tokenSecret, googleClientId, testMode } = readAuthSettings(process.env);
    if (testMode) {
      new Logger(AuthModule.name).warn(
        'TEST_MODE is on: Google is faked, so anyone can sign in as anyone',
      );
    }
    return {
      module: AuthModule,
      global: true,
      imports: [
        TypeOrmModule.forFeature([User, RefreshToken]),
        JwtModule.register({
          secret: tokenSecret,
          signOptions: { algorithm: 'HS256', expiresIn: ACCESS_TOKEN_LIFETIME_SECONDS },
          verifyOptions: { algorithms: ['HS256'] },
        }),
      ],
      controllers: [AuthController, ...(testMode ? [TestModeController] : [])],
      providers: [
        AuthService,
        {
          provide: GoogleVerifier,
          useValue: testMode ? new FakeGoogleVerifier() : new RealGoogleVerifier(googleClientId),
        },
      ],
      // With `global`, this lets any module use AccessTokenGuard without importing AuthModule.
      // Only AppModule calls register().
      exports: [JwtModule],
    };
  }
}
