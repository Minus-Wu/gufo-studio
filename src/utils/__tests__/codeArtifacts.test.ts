import { describe, expect, it } from 'vitest';
import {
  buildSandboxSrcDoc,
  detectLanguageFromPath,
  isPreviewableLanguage,
  isPreviewablePath,
  suggestCodeFilename,
} from '../codeArtifacts';

describe('codeArtifacts', () => {
  it('detects previewable html and svg languages and paths', () => {
    expect(isPreviewableLanguage('html')).toBe(true);
    expect(isPreviewableLanguage('HTML')).toBe(true);
    expect(isPreviewableLanguage('svg')).toBe(true);
    expect(isPreviewableLanguage('typescript')).toBe(false);
    expect(isPreviewablePath('src/demo.html')).toBe(true);
    expect(isPreviewablePath('assets/icon.svg')).toBe(true);
    expect(isPreviewablePath('src/app.ts')).toBe(false);
  });

  it('wraps SVG content in an isolated HTML document and leaves HTML intact', () => {
    const svgDoc = buildSandboxSrcDoc('svg', '<svg><circle r="10" /></svg>');
    expect(svgDoc).toContain('<!doctype html>');
    expect(svgDoc).toContain('<circle r="10" />');

    const html = '<h1>Hello</h1>';
    expect(buildSandboxSrcDoc('html', html)).toBe(html);
  });

  it('suggests sensible default filenames and detects highlight languages', () => {
    expect(suggestCodeFilename('html')).toBe('index.html');
    expect(suggestCodeFilename('rust')).toBe('main.rs');
    expect(suggestCodeFilename('unknown')).toBe('snippet.txt');

    expect(detectLanguageFromPath('src/main.rs')).toBe('rust');
    expect(detectLanguageFromPath('src/App.tsx')).toBe('typescript');
    expect(detectLanguageFromPath('Dockerfile')).toBe('dockerfile');
    expect(detectLanguageFromPath('README')).toBe('');
  });
});
