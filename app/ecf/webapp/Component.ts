import AppComponent from 'sap/fe/core/AppComponent';
import type ODataModel from 'sap/ui/model/odata/v4/ODataModel';
import nav from './nav';
import scope from './scope';

/**
 * The application: Fiori elements pages for the work list, the runs and a run, and pages of
 * ECF's own for the home page and the change of a run.
 *
 * @namespace ecf.ui
 */
export default class Component extends AppComponent {
  static metadata = { manifest: 'json' };

  init(): void {
    // Before the first page reads: the project the frame of the page is set to.
    (this.getModel() as ODataModel).changeHttpHeaders(scope.headers());
    super.init();
    nav.use(this);
  }
}
