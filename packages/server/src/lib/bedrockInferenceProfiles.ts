import type { LanguageModel } from 'ai';
import createDebug from 'debug';

import { toBedrockClientConfig } from './bedrockModelCatalog';
import type { BedrockCredentials } from './linkedProviderSecret';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:bedrock-profiles');

const APPLICATION_PROFILE =
  /^arn:aws[a-z-]*:bedrock:([a-z0-9-]+):\d{12}:application-inference-profile\/[a-z0-9]+$/;

const FOUNDATION_MODEL = /:foundation-model\/(.+)$/;

/** A lookup that failed is tried again after this long, never on every call. */
const RETRY_AFTER_MS = 60_000;

/**
 * Bedrock has no call that changes the model a profile serves (only create,
 * get, list, delete and tags), so an answer is kept for the process's life.
 */
const servedModels = new Map<string, string>();
const failedAt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();

type VendorModel = Extract<LanguageModel, { specificationVersion: 'v4' }>;

export type InferenceProfile = { models?: Array<{ modelArn?: string }> };

/** Whether a Bedrock model id is an application inference profile ARN. */
export const isApplicationInferenceProfile = (modelId: string): boolean => {
  return APPLICATION_PROFILE.test(modelId);
};

/** The foundation model a read profile serves; `undefined` until read. */
export const profileServedModel = (modelId: string): string | undefined => {
  return servedModels.get(modelId);
};

/* istanbul ignore next -- the real AWS control plane cannot run in CI; the
   tests replace the client module. */
const getInferenceProfile = async (args: {
  arn: string;
  credentials: BedrockCredentials;
}): Promise<InferenceProfile> => {
  const { BedrockClient, GetInferenceProfileCommand } =
    await import('@aws-sdk/client-bedrock');
  const region = APPLICATION_PROFILE.exec(args.arn)?.[1] ?? 'us-east-1';
  const client = new BedrockClient(
    toBedrockClientConfig({ region, credentials: args.credentials })
  );
  return client.send(
    new GetInferenceProfileCommand({ inferenceProfileIdentifier: args.arn })
  );
};

const readProfile = async (args: {
  arn: string;
  credentials: BedrockCredentials;
}): Promise<void> => {
  try {
    const profile = await getInferenceProfile(args);
    const served = (profile.models ?? [])
      .map((model) => {
        return FOUNDATION_MODEL.exec(model.modelArn ?? '')?.[1];
      })
      .find((modelId) => {
        return modelId !== undefined;
      });
    if (served === undefined) throw new Error('it names no foundation model');
    log('readProfile: %s serves %s', args.arn, served);
    servedModels.set(args.arn, served);
    failedAt.delete(args.arn);
  } catch (error) {
    failedAt.set(args.arn, Date.now());
    // An operator's to fix, in their AWS account: the debug logger is opt-in.
    // eslint-disable-next-line no-console
    console.warn(
      `Bedrock inference profile ${args.arn} could not be read; it is served without its model's rules until a later call reads it. Grant the provider's credential bedrock:GetInferenceProfile.`,
      loggableError(error)
    );
  }
};

/** Reads which model a profile serves, once; a failure never throws. */
export const lookUpProfile = async (args: {
  arn: string;
  credentials: BedrockCredentials;
}): Promise<void> => {
  log('lookUpProfile: arn=%s', args.arn);
  if (servedModels.has(args.arn)) return;
  const failure = failedAt.get(args.arn);
  if (failure !== undefined && Date.now() - failure < RETRY_AFTER_MS) return;
  const pending = inFlight.get(args.arn) ?? readProfile(args);
  inFlight.set(args.arn, pending);
  try {
    await pending;
  } finally {
    inFlight.delete(args.arn);
  }
};

/**
 * A model whose calls first read the profile it names, then run on what
 * `build` makes of it: the rules of the model it serves once it is read, and
 * today's otherwise.
 */
export const readingProfileFirst = (args: {
  model: LanguageModel;
  arn: string;
  lookUp: () => Promise<void>;
  build: () => LanguageModel;
}): LanguageModel => {
  const { model } = args;
  /* istanbul ignore next -- every builder returns a v4 model object. */
  if (typeof model !== 'object' || model.specificationVersion !== 'v4') {
    return model;
  }
  let read: VendorModel | undefined;
  const resolved = async (): Promise<VendorModel> => {
    if (read) return read;
    await args.lookUp();
    const built = args.build();
    /* istanbul ignore next -- every builder returns a v4 model object. */
    if (typeof built !== 'object' || built.specificationVersion !== 'v4') {
      return model;
    }
    if (profileServedModel(args.arn) !== undefined) read = built;
    return built;
  };
  return {
    specificationVersion: 'v4',
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: async (options) => {
      return (await resolved()).doGenerate(options);
    },
    doStream: async (options) => {
      return (await resolved()).doStream(options);
    },
  };
};
