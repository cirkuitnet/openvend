import 'package:material_ui/material_ui.dart';

import '../theme.dart';
import 'info_tip.dart';

/// A screen inside the shell: a title, actions, and content of a readable width.
class AppPage extends StatelessWidget {
  const AppPage({
    super.key,
    required this.title,
    this.children = const [],
    this.slivers = const [],
    this.controller,
    this.intro,
    this.actions = const [],
    this.maxWidth = 860,
    this.floatingActionButton,
  });
  final String title;

  /// What the page is for, behind an "i" next to the title.
  final String? intro;
  final List<Widget> actions;
  final double maxWidth;
  final List<Widget> children;

  /// Below [children]. For long lists, which then only build what is on screen.
  final List<Widget> slivers;
  final ScrollController? controller;
  final Widget? floatingActionButton;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: TipTitle(title, intro),
      titleSpacing: context.isWide && !Navigator.canPop(context) ? 32 : null,
      actions: [
        ...actions,
        SizedBox(width: context.isWide ? 24 : 8),
      ],
    ),
    floatingActionButton: floatingActionButton,
    body: CustomScrollView(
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
    ),
  );
}

class SectionTitle extends StatelessWidget {
  const SectionTitle(this.text, {super.key, this.trailing});
  final String text;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 28, bottom: 10),
    child: Row(
      children: [
        Expanded(
          child: Semantics(header: true, child: Text(text, style: context.text.titleMedium)),
        ),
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
