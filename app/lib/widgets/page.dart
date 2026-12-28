import 'package:material_ui/material_ui.dart';

import '../theme.dart';
import 'info_tip.dart';

/// A screen inside the shell: a title, actions, and content of a readable width.
class AppPage extends StatelessWidget {
  const AppPage({
    super.key,
    required this.title,
    this.titleWidget,
    this.children = const [],
    this.slivers = const [],
    this.controller,
    this.intro,
    this.actions = const [],
    this.maxWidth = 860,
    this.floatingActionButton,
    this.bottomBar,
  });
  final String title;

  /// In place of the title.
  final Widget? titleWidget;

  /// What the page is for, behind an "i" next to the title.
  final String? intro;
  final List<Widget> actions;
  final double maxWidth;
  final List<Widget> children;

  /// Below [children]. For long lists, which then only build what is on screen.
  final List<Widget> slivers;
  final ScrollController? controller;
  final Widget? floatingActionButton;

  /// Always in sight below the content, above the keyboard.
  final Widget? bottomBar;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: titleWidget ?? TipTitle(title, intro),
      titleSpacing: context.isWide && !Navigator.canPop(context) ? 32 : null,
      actions: [
        ...actions,
        SizedBox(width: context.isWide ? 24 : 8),
      ],
    ),
    floatingActionButton: floatingActionButton,
    body: Column(
      children: [
        Expanded(child: _content(context)),
        if (bottomBar case final bar?) _bar(context, bar),
      ],
    ),
  );

  Widget _bar(BuildContext context, Widget bar) => DecoratedBox(
    decoration: BoxDecoration(
      color: context.colors.surfaceContainerLowest,
      border: Border(top: BorderSide(color: context.colors.outlineVariant)),
    ),
    child: SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.symmetric(horizontal: context.isWide ? 32 : 16, vertical: 10),
        child: Align(
          alignment: Alignment.centerLeft,
          heightFactor: 1,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: maxWidth),
            child: bar,
          ),
        ),
      ),
    ),
  );

  Widget _content(BuildContext context) => CustomScrollView(
    controller: controller,
    slivers: [
      SliverPadding(
        padding: EdgeInsets.fromLTRB(context.isWide ? 32 : 16, 8, context.isWide ? 32 : 16, 96),
        sliver: SliverConstrainedCrossAxis(
          maxExtent: maxWidth,
          sliver: SliverMainAxisGroup(
            slivers: [
              SliverToBoxAdapter(
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [...children]),
              ),
              ...slivers,
            ],
          ),
        ),
      ),
    ],
  );
}

class SectionTitle extends StatelessWidget {
  const SectionTitle(this.text, {super.key, this.trailing});
  final String text;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 28, bottom: 10),
    // Below each other when large text needs the room.
    child: OverflowBar(
      alignment: MainAxisAlignment.spaceBetween,
      children: [
        Semantics(header: true, child: Text(text, style: context.text.titleMedium)),
        ?trailing,
      ],
    ),
  );
}

/// Rows in one card, separated by lines.
class RowsCard extends StatelessWidget {
  const RowsCard({super.key, required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Card(
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final (i, child) in children.indexed) ...[if (i > 0) const Divider(), child],
      ],
    ),
  );
}
