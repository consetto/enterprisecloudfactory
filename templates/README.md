# Process templates

One folder per template. The folder has the name of the template and holds `template.yaml`, with
the files the template refers to beside it, such as the role texts of agents.

The format is described by the schema in `packages/template-schema/template.schema.json`. Point
your editor's YAML support at it to get completion and error marks while you write.

Who may approve in a pull request: a person with the role the approval names (`by`), from an
account a system admin mapped to them. An approval does not count from a person whose own work the
change is: who opened the pull request, wrote one of its commits, started a stage of the run or
answers for one, or started the run. `separation: author` on the approval leaves out only who
opened the pull request, for a team too small for more.

A process admin checks a template with the action `check` and puts it in use for a project with
`activate`, both of the template service. A changed template is a new version: activate it again,
and it applies to runs that start from then on.
