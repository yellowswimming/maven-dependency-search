# Changelog

All notable changes to "Maven Dependency Search" will be documented in this file.

## [0.1.0] - 2026-05-02

### Added
- Initial release
- Fuzzy keyword search against Maven Central Repository
- Wildcard support: `spring-boot` automatically expands to `spring-boot*` matching all sub-artifacts
- Advanced search panel with independent fields: groupId, artifactId, packaging filter, page size
- Multi-field AND logic query construction (Solr syntax)
- Paginated result list with page number buttons, prev/next, and jump-to-page input
- Click any result to view detail: artifact info, version selector (up to 50 versions), XML preview
- One-click insert `<dependency>` XML at cursor position
- Copy to clipboard support
- Keyboard navigation: `↑`/`↓` to move between results, `Enter` to search
- Auto-debounce search (500ms) triggered on input
- VSCode theme-aware UI (adapts to light/dark themes)
- Right-click context menu entry in any editor
