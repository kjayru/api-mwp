import { BadRequestException } from '@nestjs/common';
import { AppValidationPipe } from '../../common/validation/app-validation.pipe.js';
import {
  assertProofComplete,
  mergeProof,
  publicResult,
  publicTestimonial,
} from './case-proof.js';
import { CreateCaseDto } from './dto/create-case.dto.js';
import { UpdateCaseDto } from './dto/update-case.dto.js';

const pipe = new AppValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});
const validate = <T>(metatype: new () => T, body: unknown) =>
  pipe.transform(body, { type: 'body', metatype }) as Promise<T>;

const fieldsOf = async (promise: Promise<unknown>): Promise<string[]> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BadRequestException);
  const body = (error as BadRequestException).getResponse();
  return (body as { details: { fields: string[] } }).details.fields;
};

/** Every named field has a Spanish message that starts with its path. */
const messagesOf = async (promise: Promise<unknown>) => {
  const error = (await promise.catch((e: unknown) => e)) as BadRequestException;
  return error.getResponse() as {
    message: string[];
    details: { fields: string[] };
  };
};

const EMPTY = {
  resultValue: null,
  resultLabel: null,
  testimonialQuote: null,
  testimonialAuthor: null,
  testimonialRole: null,
};

describe('case proof rules', () => {
  it('mergeProof keeps omitted values and clears null or empty ones', () => {
    const current = { ...EMPTY, resultValue: '3x', resultLabel: 'pedidos' };
    expect(mergeProof(current, { resultValue: undefined })).toEqual(current);
    expect(mergeProof(current, { resultValue: '', resultLabel: null })).toEqual(
      EMPTY,
    );
    expect(mergeProof(null, {})).toEqual(EMPTY);
  });

  it.each([
    [{ resultValue: '3x' }, ['translations.ES.resultLabel']],
    [{ resultLabel: 'pedidos' }, ['translations.ES.resultValue']],
    [{ testimonialQuote: 'Genial' }, ['translations.ES.testimonialAuthor']],
    [{ testimonialAuthor: 'Ana' }, ['translations.ES.testimonialQuote']],
    [{ testimonialRole: 'CEO' }, ['translations.ES.testimonialQuote']],
  ])('rejects the incomplete %o', async (patch, fields) => {
    const run = async () => assertProofComplete('ES', mergeProof(null, patch));
    expect(await fieldsOf(run())).toEqual(fields);
  });

  it('accepts nothing, both pairs, and a testimonial without role', () => {
    for (const patch of [
      {},
      { resultValue: '3x', resultLabel: 'pedidos' },
      { testimonialQuote: 'Genial', testimonialAuthor: 'Ana' },
    ]) {
      expect(() =>
        assertProofComplete('EN', mergeProof(null, patch)),
      ).not.toThrow();
    }
  });

  it('public shapes are null unless complete', () => {
    expect(publicResult(EMPTY)).toBeNull();
    expect(publicResult({ resultValue: '3x', resultLabel: null })).toBeNull();
    expect(publicResult({ resultValue: '3x', resultLabel: 'x' })).toEqual({
      value: '3x',
      label: 'x',
    });
    expect(publicTestimonial(EMPTY)).toBeNull();
    expect(
      publicTestimonial({
        testimonialQuote: 'Genial',
        testimonialAuthor: 'Ana',
        testimonialRole: null,
      }),
    ).toEqual({ quote: 'Genial', author: 'Ana', role: null });
  });
});

describe('case proof DTOs', () => {
  it('reports Spanish messages that start with the field path', async () => {
    const { message, details } = await messagesOf(
      validate(UpdateCaseDto, {
        demoUrl: `http://x.com/${'a'.repeat(300)}`,
        translations: {
          ES: { resultValue: 5, testimonialRole: 'a'.repeat(81) },
          EN: { testimonialAuthor: 'a'.repeat(81) },
        },
      }),
    );
    expect(details.fields.sort()).toEqual([
      'demoUrl',
      'translations.EN.testimonialAuthor',
      'translations.ES.resultValue',
      'translations.ES.testimonialRole',
    ]);
    for (const field of details.fields) {
      expect(message.some((m) => m.startsWith(`${field} `))).toBe(true);
    }
    expect(message.join()).not.toMatch(/must|should/);
  });

  it.each([
    'http://demo.example.com',
    'demo.example.com',
    `https://demo.example.com/${'a'.repeat(300)}`,
  ])('rejects the demoUrl %s', async (demoUrl) => {
    expect(await fieldsOf(validate(UpdateCaseDto, { demoUrl }))).toEqual([
      'demoUrl',
    ]);
  });

  it('accepts an https demoUrl; "" and null clear it', async () => {
    const of = async (demoUrl: unknown) =>
      (await validate(UpdateCaseDto, { demoUrl })).demoUrl;
    expect(await of(' https://demo.example.com ')).toBe(
      'https://demo.example.com',
    );
    expect(await of('')).toBeNull();
    expect(await of(null)).toBeNull();
  });

  it.each([
    ['resultValue', 24],
    ['resultLabel', 80],
    ['testimonialQuote', 600],
    ['testimonialAuthor', 80],
    ['testimonialRole', 80],
  ])('limits %s to %i characters, on create and update', async (field, max) => {
    const update = (value: string) =>
      validate(UpdateCaseDto, { translations: { EN: { [field]: value } } });
    const create = (value: string) =>
      validate(CreateCaseDto, {
        type: 'TOOL',
        translations: { ES: { title: 'T', [field]: value } },
      });
    await expect(update('a'.repeat(max))).resolves.toBeDefined();
    await expect(create('a'.repeat(max))).resolves.toBeDefined();
    expect(await fieldsOf(update('a'.repeat(max + 1)))).toEqual([
      `translations.EN.${field}`,
    ]);
    expect(await fieldsOf(create('a'.repeat(max + 1)))).toEqual([
      `translations.ES.${field}`,
    ]);
  });
});
