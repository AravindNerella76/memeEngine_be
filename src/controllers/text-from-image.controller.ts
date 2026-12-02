import { BadRequestException, Body, Controller, HttpCode, HttpException, Logger, Post, ServiceUnavailableException, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ImageValidationError } from '../security/image-verify';
import { normalizeImageBuffer } from '../security/image-normalize';
import { VisionCliRunner, VisionError } from '../vision/vision-cli.runner';
import { makeVerificationCode, prepareImageForVision } from '../vision/vision-image-prep';
import { getConfig } from '../config/app-config';
import { buildReadTextPrompt, isTextField, TEXT_FIELDS, validateReadText } from '../services/text-from-image';

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_AT_ONCE = 3;

/**
 * POST /api/text/from-image  (multipart: "image", one picture; "field", which meme field it is for)
 *
 * The words of a screenshot for one field of a meme made by hand (headline, statement, punchline, a picture's label
 * ...). Nothing is stored: the picture is read and dropped, and the words go back for the owner to check in the field.
 */
@Controller('api/text')
export class TextFromImageController {
  private readonly logger = new Logger(TextFromImageController.name);
  private running = 0;
  /** Test hook: the code printed under the picture. */
  makeCode: () => string = makeVerificationCode;

  constructor(private readonly runner: VisionCliRunner) {}

  @Post('from-image')
  @HttpCode(200)
  @UseInterceptors(FileFieldsInterceptor([{ name: 'image', maxCount: 1 }], { storage: memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1, fields: 1, parts: 2 } }))
  async read(@UploadedFiles() files: { image?: { buffer: Buffer }[] }, @Body() body: Record<string, unknown>): Promise<{ text: string; field: string }> {
    const file = files?.image?.[0];
    if (!file?.buffer?.length) throw new BadRequestException('Choose a picture (field "image").');
    const field = body?.field ?? 'statement';
    if (!isTextField(field)) throw new BadRequestException(`"field" must be one of: ${Object.keys(TEXT_FIELDS).join(', ')}.`);
    if (!this.runner.isConfigured()) throw new ServiceUnavailableException('The AI is not set up on this server, so text cannot be read from pictures. Type the words instead.');
    if (this.running >= MAX_AT_ONCE) throw new HttpException({ statusCode: 429, message: 'Reading other pictures right now. Try again in a moment.' }, 429);

    this.running++;
    try {
      let picture: Buffer;
      try {
        picture = (await normalizeImageBuffer(file.buffer)).buffer;
      } catch (err) {
        if (err instanceof ImageValidationError) throw new BadRequestException(err.message);
        throw err;
      }
      const code = this.makeCode();
      // large enough that small print in a screenshot stays readable
      const prepared = await prepareImageForVision(picture, { code, maxSide: 1600 });
      const { value } = await this.runner.runJsonTask({
        purpose: 'text_reading',
        model: getConfig().vision.verifyModel,
        prompt: buildReadTextPrompt(field),
        images: [{ name: 'text.jpg', data: prepared.buffer }],
        timeoutMs: 60_000,
        maxAttempts: 2,
        validate: json => validateReadText(json, code)
      });
      return { text: value, field };
    } catch (err) {
      if (err instanceof VisionError) {
        this.logger.warn(`Text from image failed: ${err.message}`);
        throw new ServiceUnavailableException('The AI could not read this picture just now. Try again, or type the words.');
      }
      throw err;
    } finally {
      this.running--;
    }
  }
}
