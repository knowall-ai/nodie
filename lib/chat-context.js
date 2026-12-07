/**
 * The context size every chat-model request uses (local voice turns, intent checks, the residency
 * warm-up). Ollama reloads a model whose loaded context differs from a request's num_ctx, so a warm-up
 * at another size (or none) does not warm it: the next real request pays the whole load again.
 */
const CHAT_NUM_CTX = 8192;
module.exports = { CHAT_NUM_CTX };
