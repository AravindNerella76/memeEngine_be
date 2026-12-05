import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { AuthController } from './auth/auth.controller';
import { WhatsAppLoginController } from './auth/whatsapp-login.controller';
import { WhatsAppLoginService } from './auth/whatsapp-login.service';
import { PushController } from './controllers/push.controller';
import { ImageConvertController } from './controllers/image-convert.controller';
import { TextFromImageController } from './controllers/text-from-image.controller';
import { BrandLogoController } from './controllers/brand-logo.controller';
import { BrandLogoService } from './services/brand-logo.service';
import { BrandLogo, BrandLogoSchema } from './schemas/brand-logo.schema';
import { PushService } from './services/push.service';
import { PushDevice, PushDeviceSchema, PushKeys, PushKeysSchema } from './schemas/push.schemas';
import { SignInAlertService } from './services/signin-alerts.service';
import { HealthService } from './services/health.service';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { AuthSession, AuthSessionSchema, AuthUser, AuthUserSchema } from './auth/auth.schemas';
import { AppController } from './app.controller';
import { MemeController } from './controllers/meme.controller';
import { DesignProfileController, SystemController } from './controllers/system.controller';
import { SettingsController } from './controllers/settings.controller';
import { ImageSelectionController } from './controllers/image-selection.controller';
import { ImageSelectionService } from './services/image-selection.service';
import { SettingsPreviewService } from './services/settings-preview.service';
import { LayoutEngineService } from './services/layout-engine.service';
import { CanvasRendererService } from './services/canvas-renderer.service';
import { MemeEngineService } from './services/meme-engine.service';
import { RegenerationService } from './services/regeneration.service';
import { ViralMemeAnalyzerService } from './services/viral-meme-analyzer.service';
import { InternetSubjectDiscoveryService } from './services/internet-subject-discovery.service';
import { ViralAdaptationService } from './services/viral-adaptation.service';
import { AdaptationJobService } from './services/adaptation-job.service';
import { DesignProfileRecord, DesignProfileSchema, DesignProfileService } from './design/design-profile.service';
import { Meme, MemeSchema } from './schemas/meme.schema';
import { InstagramAccount, InstagramAccountSchema } from './schemas/instagram-account.schema';
import { WhatsAppSession, WhatsAppSessionSchema } from './schemas/whatsapp-session.schema';
import { InstagramController } from './controllers/instagram.controller';
import { WhatsAppController } from './controllers/whatsapp.controller';
import { InstagramOAuthService } from './services/instagram-oauth.service';
import { InstagramTokenService } from './services/instagram-token.service';
import { InstagramPublisherService } from './services/instagram-publisher.service';
import { WhatsAppService } from './services/whatsapp.service';
import { MemeFormat, MemeFormatSchema } from './schemas/meme-format.schema';
import { FormatLibraryService } from './services/format-library.service';
import { WhatsAppCredentials, WhatsAppCredentialsSchema } from './schemas/whatsapp-credentials.schema';
import { WhatsAppCredentialsService } from './services/whatsapp-credentials.service';
import { WhatsAppActivity, WhatsAppActivitySchema, WhatsAppMember, WhatsAppMemberSchema } from './schemas/whatsapp-member.schema';
import { WhatsAppMembersService } from './services/whatsapp-members.service';
import { FormatController } from './controllers/format.controller';
import { ThumbnailService } from './services/thumbnail.service';
import { ReactionImage, ReactionImageSchema } from './schemas/reaction-image.schema';
import { MemeImage, MemeImageSchema } from './schemas/meme-image.schema';
import { ReactionLibraryService } from './services/reaction-library.service';
import { ReactionController } from './controllers/reaction.controller';
import { VisionCliRunner } from './vision/vision-cli.runner';
import { ProviderUsageRecord, ProviderUsageSchema, ProviderUsageService } from './discovery/provider-usage';
import { getConfig } from './config/app-config';
import { ScheduledPost, ScheduledPostSchema } from './schemas/scheduled-post.schema';
import { MediaInsight, MediaInsightSchema } from './schemas/media-insight.schema';
import { ExpoPushDevice, ExpoPushDeviceSchema } from './schemas/push.schemas';
import { ScheduleController } from './controllers/schedule.controller';
import { VideoController } from './controllers/video.controller';
import { InsightsController } from './controllers/insights.controller';
import { ReactionSwapController } from './controllers/reaction-swap.controller';
import { PostSchedulerService } from './services/post-scheduler.service';
import { VideoService } from './services/video.service';
import { InsightsService } from './services/insights.service';
import { ReactionIntelligenceService } from './services/reaction-intelligence.service';
import { InstagramLinkService } from './services/instagram-link.service';
import { LinkController } from './controllers/link.controller';
import { PhoneUploadController } from './controllers/phone-upload.controller';
import { PhoneUploadService } from './services/phone-upload.service';

@Module({
  imports: [
    MongooseModule.forRoot(getConfig().mongoUri, {
      serverSelectionTimeoutMS: 5000,
    }),
    MongooseModule.forFeature([
      { name: Meme.name, schema: MemeSchema },
      { name: DesignProfileRecord.name, schema: DesignProfileSchema },
      { name: ProviderUsageRecord.name, schema: ProviderUsageSchema },
      { name: InstagramAccount.name, schema: InstagramAccountSchema },
      { name: WhatsAppSession.name, schema: WhatsAppSessionSchema },
      { name: MemeFormat.name, schema: MemeFormatSchema },
      { name: WhatsAppCredentials.name, schema: WhatsAppCredentialsSchema },
      { name: WhatsAppMember.name, schema: WhatsAppMemberSchema },
      { name: WhatsAppActivity.name, schema: WhatsAppActivitySchema },
      { name: AuthUser.name, schema: AuthUserSchema },
      { name: AuthSession.name, schema: AuthSessionSchema },
      { name: ReactionImage.name, schema: ReactionImageSchema },
      { name: MemeImage.name, schema: MemeImageSchema },
      { name: PushDevice.name, schema: PushDeviceSchema },
      { name: PushKeys.name, schema: PushKeysSchema },
      { name: ExpoPushDevice.name, schema: ExpoPushDeviceSchema },
      { name: ScheduledPost.name, schema: ScheduledPostSchema },
      { name: MediaInsight.name, schema: MediaInsightSchema },
      { name: BrandLogo.name, schema: BrandLogoSchema }
    ])
  ],
  controllers: [
    AppController,
    AuthController,
    WhatsAppLoginController,
    MemeController,
    DesignProfileController,
    SettingsController,
    ImageSelectionController,
    SystemController,
    InstagramController,
    WhatsAppController,
    FormatController,
    ReactionController,
    PushController,
    ImageConvertController,
    TextFromImageController,
    BrandLogoController,
    ScheduleController,
    VideoController,
    InsightsController,
    ReactionSwapController,
    LinkController,
    PhoneUploadController
  ],
  providers: [
    AuthService,
    WhatsAppLoginService,
    ThumbnailService,
    ReactionLibraryService,
    // Every route needs a signed-in session unless it is marked @Public()
    { provide: APP_GUARD, useClass: AuthGuard },
    VisionCliRunner,
    LayoutEngineService,
    CanvasRendererService,
    MemeEngineService,
    RegenerationService,
    ViralMemeAnalyzerService,
    InternetSubjectDiscoveryService,
    ViralAdaptationService,
    AdaptationJobService,
    DesignProfileService,
    SettingsPreviewService,
    ImageSelectionService,
    ProviderUsageService,
    InstagramTokenService,
    InstagramOAuthService,
    InstagramPublisherService,
    WhatsAppService,
    FormatLibraryService,
    WhatsAppCredentialsService,
    WhatsAppMembersService,
    PushService,
    SignInAlertService,
    HealthService,
    PostSchedulerService,
    VideoService,
    InsightsService,
    ReactionIntelligenceService,
    BrandLogoService,
    InstagramLinkService,
    PhoneUploadService
  ],
})
export class AppModule {}
