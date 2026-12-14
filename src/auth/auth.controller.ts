import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';

import { SetInitialPasswordDto } from './dto/set-initial-password.dto';

import type { AuthenticatedUserContext } from './authenticated-user.types';

import { AuthService } from './auth.service';

import { CurrentUser } from './decorators/current-user.decorator';

import { ForgotPasswordDto } from './dto/forgot-password.dto';

import { LoginDto } from './dto/login.dto';

import { RefreshTokenDto } from './dto/refresh-token.dto';

import { ResetPasswordDto } from './dto/reset-password.dto';

import { ValidateResetTokenDto } from './dto/validate-reset-token.dto';

import { VerifyEmailDto } from './dto/verify-email.dto';

import { JwtAuthGuard } from './guards/jwt-auth.guard';

import { EmailVerificationService } from './services/email-verification.service';

import { PasswordResetService } from './services/password-reset.service';

/* 20 requests / minute / IP on every auth route (brute-force protection). */
@Throttle({ default: { limit: 20, ttl: 60000 } })
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,

    private readonly passwordResetService: PasswordResetService,

    private readonly emailVerificationService: EmailVerificationService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(
    @Body()
    loginDto: LoginDto,

    @Ip()
    clientIp: string,
  ) {
    return this.authService.login(loginDto, clientIp);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(
    @Body()
    refreshTokenDto: RefreshTokenDto,
  ) {
    return this.authService.refresh(refreshTokenDto);
  }

  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(
    @Body()
    dto: ForgotPasswordDto,
  ) {
    return this.passwordResetService.forgotPassword(dto.email);
  }

  @Post('reset-password/validate')
  @HttpCode(HttpStatus.OK)
  validateResetToken(
    @Body()
    dto: ValidateResetTokenDto,
  ) {
    return this.passwordResetService.validateToken(dto.token);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(
    @Body()
    dto: ResetPasswordDto,
  ) {
    return this.passwordResetService.resetPassword(dto.token, dto.new_password);
  }

  /*
   * Public — the frontend page opened from the verification email
   * sends the token here.
   */
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  verifyEmail(
    @Body()
    dto: VerifyEmailDto,
  ) {
    return this.emailVerificationService.verifyEmail(dto.token);
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  logout(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.authService.logout(currentUser.claims.sid);
  }

  @Post('logout-all')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  logoutAll(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ) {
    return this.authService.logoutAll(currentUser.claims.sub);
  }

  /* First password of an owner who arrived from Central (has no password). */
  @Post('set-initial-password')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  setInitialPassword(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,

    @Body()
    dto: SetInitialPasswordDto,
  ) {
    return this.authService.setInitialPassword(
      currentUser.claims.sub,
      dto.new_password,
    );
  }
}
